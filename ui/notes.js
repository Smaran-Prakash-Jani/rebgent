'use strict';
/* Memory: Rebgent's own notes app over the team vault (plain Markdown files).
   List and search on the left, the note in the middle (read or edit), links on the right,
   and a graph of the whole vault. */

const Notes = (() => {
  const api = () => window.rebgent.vault;
  let root;
  let idx = [];
  let dir = '';
  let current = null; // path
  let mode = 'read'; // read | edit | graph
  let text = '';
  let saved = '';
  let saveTimer = null;
  let collapsed = store.get('notesCollapsed', { Runs: true, Agents: true });
  let bigGraph = null;
  let smallGraph = null;
  let searchSeq = 0;
  const el = {};

  const FOLDER_ORDER = ['', 'Projects', 'Councils', 'Runs', 'Agents'];
  const DATE_PREFIX = /^\d{4}-\d{2}-\d{2} \d{4} /;
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  // Run and council notes start with a date; drop it, unless another note would then look the same.
  const display = (n) => {
    const plain = n.title.replace(DATE_PREFIX, '');
    if (plain === n.title || idx.filter((x) => x.title.replace(DATE_PREFIX, '') === plain).length < 2) return plain;
    const [, mo, d, hh, mm] = n.title.match(/^\d{4}-(\d{2})-(\d{2}) (\d{2})(\d{2})/);
    return `${plain}, ${MONTHS[mo - 1]} ${+d} ${hh}:${mm}`;
  };
  const folderOf = (rel) => (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '');

  function colorFor(n) {
    if (n.folder === 'Agents') {
      const id = Object.keys(AGENT_INFO).find((k) => AGENT_LABEL(k).toLowerCase() === n.title.toLowerCase());
      if (id) return agentColor(id);
    }
    const css = getComputedStyle(document.documentElement);
    if (n.folder === 'Projects') return css.getPropertyValue('--chalk').trim();
    if (n.folder === 'Councils') return css.getPropertyValue('--sand').trim();
    if (n.folder === 'Runs') return css.getPropertyValue('--dust').trim();
    return css.getPropertyValue('--paper').trim();
  }

  // ---------------------------------------------------------------- layout
  function mount(container) {
    root = container;
    el.search = h('input', { class: 'ns-search', type: 'search', placeholder: 'Search notes', 'aria-label': 'Search notes', oninput: onSearch, onkeydown: (e) => e.key === 'Escape' && ((e.target.value = ''), onSearch()) });
    el.newBtn = h('button', { class: 'btn ghost small', title: 'New note', onclick: startNewNote }, icon('plus', 14), 'New note');
    el.list = h('div', { class: 'ns-list', role: 'tree' });
    el.count = h('span', { class: 'ns-count' });
    el.graphBtn = h('button', { class: 'btn ghost small', onclick: () => setMode(mode === 'graph' ? 'read' : 'graph') }, icon('graph', 14), 'Graph');
    el.folderBtn = h('button', { class: 'btn ghost small', title: 'Open the vault folder', onclick: () => api().openFolder() }, icon('folder', 14), 'Folder');
    const side = h(
      'aside',
      { class: 'notes-side' },
      h('div', { class: 'ns-top' }, h('label', { class: 'ns-searchbox' }, icon('search', 14), el.search), el.newBtn),
      el.list,
      h('div', { class: 'ns-foot' }, el.count, h('span', { class: 'fill' }), el.graphBtn, el.folderBtn),
    );

    el.crumb = h('div', { class: 'nm-crumb' });
    el.state = h('span', { class: 'nm-state' });
    el.readBtn = h('button', { class: 'seg-btn', onclick: () => setMode('read') }, 'Read');
    el.editBtn = h('button', { class: 'seg-btn', onclick: () => setMode('edit') }, 'Edit');
    el.renameBtn = h('button', { class: 'btn ghost small icon-only', title: 'Rename', 'aria-label': 'Rename', onclick: startRename }, icon('rename', 15));
    el.trashBtn = h('button', { class: 'btn ghost small icon-only', title: 'Move to trash', 'aria-label': 'Move to trash', onclick: askTrash }, icon('trash', 15));
    el.tools = h('div', { class: 'nm-tools' }, el.state, h('div', { class: 'seg' }, el.readBtn, el.editBtn), el.renameBtn, el.trashBtn);
    el.bar = h('div', { class: 'nm-bar' }, el.crumb, el.tools);
    el.preview = h('article', { class: 'nm-preview md', onclick: onPreviewClick });
    el.editor = h('textarea', { class: 'nm-editor', spellcheck: false, oninput: onType, onkeydown: onEditorKey, onblur: () => setTimeout(hideSuggest, 150) });
    el.suggest = h('div', { class: 'nm-suggest hidden', role: 'listbox' });
    el.graphCanvas = h('canvas', { class: 'nm-graph' });
    el.graphHint = h('div', { class: 'nm-graph-hint' }, 'Drag to move, scroll to zoom, click a note to open it.');
    el.graphWrap = h('div', { class: 'nm-graph-wrap hidden' }, el.graphCanvas, el.graphHint);
    el.page = h('div', { class: 'nm-page' }, el.preview, el.editor, el.suggest);
    const main = h('section', { class: 'notes-main' }, el.bar, el.page, el.graphWrap);

    el.backlinks = h('div', { class: 'ni-list' });
    el.outlinks = h('div', { class: 'ni-list' });
    el.missing = h('div', { class: 'ni-list' });
    el.tags = h('div', { class: 'ni-tags' });
    el.local = h('canvas', { class: 'ni-graph' });
    const info = h(
      'aside',
      { class: 'notes-info' },
      h('section', {}, h('h3', {}, 'Linked from'), el.backlinks),
      h('section', {}, h('h3', {}, 'Links to'), el.outlinks),
      h('section', { class: 'ni-missing-sec' }, h('h3', {}, 'Not written yet'), el.missing),
      h('section', {}, h('h3', {}, 'Nearby'), el.local),
      h('section', { class: 'ni-tags-sec' }, h('h3', {}, 'Tags'), el.tags),
    );
    root.replaceChildren(h('div', { class: 'notes' }, side, main, info));
    smallGraph = new NoteGraph(el.local, { compact: true, onOpen: (p) => open(p) });
  }

  // ---------------------------------------------------------------- data
  async function refresh(keep = true) {
    const r = await api().index();
    idx = r.notes;
    dir = r.dir;
    el.count.textContent = `${idx.length} notes`;
    el.count.title = dir;
    if (!el.search.value.trim()) renderList();
    if (keep && current && idx.some((n) => n.path === current)) {
      if (mode !== 'edit') await open(current, { keepMode: true });
    } else if (!current || !idx.some((n) => n.path === current)) {
      await open(idx.find((n) => n.path === 'Home.md')?.path || idx[0]?.path);
    }
    if (mode === 'graph') drawBigGraph();
    return idx;
  }

  function renderList() {
    const groups = new Map();
    for (const n of idx) {
      const f = n.folder || '';
      if (!groups.has(f)) groups.set(f, []);
      groups.get(f).push(n);
    }
    const order = [...FOLDER_ORDER, ...[...groups.keys()].filter((f) => !FOLDER_ORDER.includes(f)).sort()];
    const out = [];
    for (const f of order) {
      const notes = groups.get(f);
      if (!notes) continue;
      notes.sort((a, b) => (f === 'Runs' || f === 'Councils' ? b.mtime - a.mtime : display(a).localeCompare(display(b))));
      if (f) {
        const isClosed = !!collapsed[f];
        out.push(
          h(
            'button',
            { class: `ns-folder${isClosed ? ' closed' : ''}`, 'aria-expanded': String(!isClosed), onclick: () => ((collapsed[f] = !collapsed[f]), store.set('notesCollapsed', collapsed), renderList()) },
            h('span', { class: 'caret' }),
            f,
            h('span', { class: 'n' }, notes.length),
          ),
        );
        if (isClosed) continue;
      }
      for (const n of notes) out.push(noteItem(n, f));
    }
    if (!idx.length) out.push(h('p', { class: 'empty' }, 'No notes yet. Every build and council adds one; you can also write your own.'));
    el.list.replaceChildren(...out);
  }

  function noteItem(n, f) {
    const timed = f === 'Runs' || f === 'Councils';
    return h(
      'button',
      { class: `ns-item${n.path === current ? ' active' : ''}${f ? ' nested' : ''}`, dataset: { path: n.path }, title: n.path, onclick: () => open(n.path) },
      h('span', { class: 't' }, display(n)),
      timed ? h('span', { class: 'd' }, ago(n.mtime)) : null,
    );
  }

  function onSearch() {
    const q = el.search.value.trim();
    clearTimeout(onSearch.t);
    if (!q) return renderList();
    onSearch.t = setTimeout(async () => {
      const seq = ++searchSeq;
      const res = await api().search(q);
      if (seq !== searchSeq) return;
      const mark = (s) => {
        const i = s.toLowerCase().indexOf(q.toLowerCase());
        return i < 0 ? [s] : [s.slice(0, i), h('mark', {}, s.slice(i, i + q.length)), s.slice(i + q.length)];
      };
      el.list.replaceChildren(
        ...(res.length
          ? res.map((r) =>
              h(
                'button',
                { class: `ns-hit${r.path === current ? ' active' : ''}`, onclick: () => open(r.path) },
                h('span', { class: 't' }, ...mark(r.title.replace(DATE_PREFIX, ''))),
                h('span', { class: 'f' }, r.folder || 'Vault'),
                ...r.lines.slice(0, 2).map((l) => h('span', { class: 'l' }, ...mark(short(l, 110)))),
              ),
            )
          : [h('p', { class: 'empty' }, `Nothing matches “${q}”.`)]),
      );
    }, 180);
  }

  // ---------------------------------------------------------------- one note
  async function open(rel, { keepMode = false, edit = false } = {}) {
    if (!rel) {
      el.preview.replaceChildren(h('p', { class: 'empty' }, 'Choose a note on the left, or write a new one.'));
      return;
    }
    if (current && current !== rel && text !== saved) await saveNow();
    current = rel;
    text = saved = (await api().read(rel)) ?? '';
    for (const b of $$('.ns-item, .ns-hit', el.list)) b.classList.toggle('active', b.dataset.path === rel);
    const note = idx.find((n) => n.path === rel);
    const f = folderOf(rel);
    el.crumb.replaceChildren(...(f ? [h('span', { class: 'f' }, f), h('span', { class: 'sep' }, '/')] : []), h('span', { class: 'n' }, note ? display(note) : rel.replace(/\.md$/, '')));
    el.editor.value = text;
    setState('');
    if (edit) mode = 'edit';
    else if (!keepMode && mode === 'graph') mode = 'read';
    applyMode();
    renderInfo(rel);
  }

  function renderPreview() {
    el.preview.innerHTML = window.renderMarkdown(text) || '<p class="empty">This note is empty. Choose Edit to write in it.</p>';
    for (const a of $$('a.wikilink', el.preview)) {
      const target = resolve(a.dataset.wiki);
      if (!target) a.classList.add('missing');
      else a.dataset.path = target;
    }
  }

  function resolve(target) {
    const t = String(target).trim().replace(/\.md$/i, '').toLowerCase();
    const exact = idx.find((n) => n.path.replace(/\.md$/, '').toLowerCase() === t);
    if (exact) return exact.path;
    const base = t.split('/').pop();
    return idx.filter((n) => n.title.toLowerCase() === base).sort((a, b) => a.path.length - b.path.length)[0]?.path || null;
  }

  async function openWiki(target) {
    const p = resolve(target);
    if (p) return open(p);
    const created = await api().create(target.split('/').pop(), target.includes('/') ? target.slice(0, target.lastIndexOf('/')) : '');
    await refresh(false);
    toast(`Created “${target}”`);
    await open(created, { edit: true });
  }

  function onPreviewClick(e) {
    const a = e.target.closest('a');
    if (!a) return;
    e.preventDefault();
    if (a.dataset.path) open(a.dataset.path);
    else if (a.dataset.wiki) openWiki(a.dataset.wiki);
    else if (a.dataset.ext) window.rebgent.openExternal(a.getAttribute('href'));
  }

  async function renderInfo(rel) {
    const note = idx.find((n) => n.path === rel);
    const link = (p, extra) => {
      const n = idx.find((x) => x.path === p);
      return h('button', { class: 'ni-link', onclick: () => open(p), title: p }, h('span', { class: 'dot', style: { background: n ? colorFor(n) : 'var(--dust)' } }), h('span', { class: 't' }, n ? display(n) : p), extra);
    };
    const back = await api().backlinks(rel);
    if (rel !== current) return;
    el.backlinks.replaceChildren(...(back.length ? back.map((b) => link(b.path, b.lines[0] ? h('span', { class: 'ctx' }, short(b.lines[0].replace(/^\s*(?:[-*+]|\d+\.)\s+(?:\[[ xX]\]\s+)?/, '').replace(/[*_`]/g, '').replace(/\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|([^\]]+))?\]\]/g, (_, t, s) => s || t.split('/').pop()), 120)) : null)) : [h('p', { class: 'empty' }, 'No other note links here yet.')]));
    const outs = note?.links || [];
    el.outlinks.replaceChildren(...(outs.length ? outs.map((p) => link(p)) : [h('p', { class: 'empty' }, 'This note links to nothing yet. Type [[ while editing to link a note.')]));
    const miss = note?.unresolved || [];
    el.missing.parentElement.classList.toggle('hidden', !miss.length);
    el.missing.replaceChildren(...miss.map((m) => h('button', { class: 'ni-link missing', title: `Create “${m}”`, onclick: () => openWiki(m) }, h('span', { class: 'dot' }), h('span', { class: 't' }, m))));
    const tags = note?.tags || [];
    el.tags.parentElement.classList.toggle('hidden', !tags.length);
    el.tags.replaceChildren(...tags.map((t) => h('button', { class: 'tag', onclick: () => ((el.search.value = t), onSearch()) }, t)));
    // nearby graph: the note, everything it links to, and everything linking to it
    const near = new Set([rel, ...outs, ...back.map((b) => b.path)]);
    const nodes = idx.filter((n) => near.has(n.path)).map((n) => ({ id: n.path, label: display(n), color: colorFor(n) }));
    const edges = [];
    for (const n of idx) if (near.has(n.path)) for (const l of n.links) if (near.has(l)) edges.push([n.path, l]);
    smallGraph.setData(nodes, edges, rel);
  }

  // ---------------------------------------------------------------- modes
  function setMode(m) {
    if (m === mode) return;
    if (mode === 'edit' && text !== saved) saveNow();
    mode = m;
    applyMode();
  }

  function applyMode() {
    const g = mode === 'graph';
    el.page.classList.toggle('hidden', g);
    el.graphWrap.classList.toggle('hidden', !g);
    el.tools.classList.toggle('hidden', g);
    el.graphBtn.classList.toggle('on', g);
    el.readBtn.classList.toggle('on', mode === 'read');
    el.editBtn.classList.toggle('on', mode === 'edit');
    el.preview.classList.toggle('hidden', mode !== 'read');
    el.editor.classList.toggle('hidden', mode !== 'edit');
    if (g) {
      el.crumb.replaceChildren(h('span', { class: 'n' }, 'Graph of the vault'), h('span', { class: 'f' }, `${idx.length} notes`));
      drawBigGraph();
    } else if (mode === 'read') renderPreview();
    else {
      hideSuggest();
      el.editor.focus();
    }
  }

  function drawBigGraph() {
    if (!bigGraph) bigGraph = new NoteGraph(el.graphCanvas, { onOpen: (p) => open(p) });
    const nodes = idx.map((n) => ({ id: n.path, label: display(n), color: colorFor(n) }));
    const edges = [];
    for (const n of idx) for (const l of n.links) edges.push([n.path, l]);
    requestAnimationFrame(() => bigGraph.setData(nodes, edges, current));
  }

  // ---------------------------------------------------------------- editing
  function setState(s) {
    el.state.textContent = s;
  }

  function onType() {
    text = el.editor.value;
    setState('Unsaved');
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveNow, 800);
    updateSuggest();
  }

  async function saveNow() {
    clearTimeout(saveTimer);
    if (!current || text === saved) return;
    const rel = current;
    const body = text;
    setState('Saving');
    await api().write(rel, body);
    if (rel === current) {
      saved = body;
      setState('Saved');
    }
    const r = await api().index();
    idx = r.notes;
    if (rel === current) renderInfo(rel);
  }

  // [[ suggestions while typing
  let sugg = [];
  let suggI = 0;
  function updateSuggest() {
    const pos = el.editor.selectionStart;
    const before = el.editor.value.slice(Math.max(0, pos - 80), pos);
    const m = before.match(/\[\[([^\]\n|#]*)$/);
    if (!m) return hideSuggest();
    const q = m[1].toLowerCase();
    sugg = idx
      .filter((n) => n.path !== current && (display(n).toLowerCase().includes(q) || n.path.toLowerCase().includes(q)))
      .sort((a, b) => Number(display(b).toLowerCase().startsWith(q)) - Number(display(a).toLowerCase().startsWith(q)))
      .slice(0, 8);
    suggI = 0;
    if (!sugg.length) return hideSuggest();
    paintSuggest();
  }
  function paintSuggest() {
    el.suggest.replaceChildren(
      h('div', { class: 'sg-head' }, 'Link a note'),
      ...sugg.map((n, i) => h('button', { class: `sg-item${i === suggI ? ' on' : ''}`, role: 'option', onmousedown: (e) => (e.preventDefault(), pickSuggest(i)) }, h('span', { class: 'dot', style: { background: colorFor(n) } }), display(n), h('span', { class: 'f' }, n.folder || ''))),
    );
    el.suggest.classList.remove('hidden');
  }
  function hideSuggest() {
    el.suggest.classList.add('hidden');
    sugg = [];
  }
  function pickSuggest(i) {
    const n = sugg[i];
    if (!n) return;
    const pos = el.editor.selectionStart;
    const v = el.editor.value;
    const start = v.lastIndexOf('[[', pos);
    const name = idx.filter((x) => x.title === n.title).length > 1 ? n.path.replace(/\.md$/, '') : n.title;
    const after = v.slice(pos).startsWith(']]') ? v.slice(pos + 2) : v.slice(pos);
    el.editor.value = `${v.slice(0, start)}[[${name}]]${after}`;
    const caret = start + name.length + 4;
    el.editor.setSelectionRange(caret, caret);
    hideSuggest();
    onType();
  }
  function onEditorKey(e) {
    if (!el.suggest.classList.contains('hidden') && sugg.length) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        suggI = (suggI + (e.key === 'ArrowDown' ? 1 : sugg.length - 1)) % sugg.length;
        return paintSuggest();
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        return pickSuggest(suggI);
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        return hideSuggest();
      }
    }
    if (e.key === 'Tab') {
      e.preventDefault();
      el.editor.setRangeText('  ', el.editor.selectionStart, el.editor.selectionEnd, 'end');
      onType();
    }
  }

  // ---------------------------------------------------------------- new, rename, trash
  function startNewNote() {
    if ($('.ns-new', el.list)) return $('.ns-new input', el.list).focus();
    const folder = current ? folderOf(current) : '';
    const input = h('input', { placeholder: folder ? `New note in ${folder}` : 'New note name', 'aria-label': 'New note name' });
    const row = h('div', { class: 'ns-new' }, input);
    const done = async (go) => {
      const name = input.value.trim();
      row.remove();
      if (!go || !name) return;
      const rel = await api().create(name, folder);
      await refresh(false);
      await open(rel, { edit: true });
      toast(`Created “${name}”`);
    };
    input.addEventListener('keydown', (e) => (e.key === 'Enter' ? done(true) : e.key === 'Escape' && done(false)));
    input.addEventListener('blur', () => done(!!input.value.trim()));
    el.list.prepend(row);
    input.focus();
  }

  function startRename() {
    if (!current) return;
    const note = idx.find((n) => n.path === current);
    const input = h('input', { class: 'nm-rename', value: note ? note.title : '', 'aria-label': 'New name' });
    el.crumb.replaceChildren(input);
    input.focus();
    input.select();
    let finished = false;
    const done = async (go) => {
      if (finished) return;
      finished = true;
      const name = input.value.trim();
      if (go && name && name !== note?.title) {
        try {
          await saveNow();
          const p = await api().rename(current, name);
          current = p;
          toast(`Renamed to “${name}”; links to it were updated`);
        } catch (err) {
          toast(String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), 'bad');
        }
      }
      await refresh(true);
      await open(current, { keepMode: true });
    };
    input.addEventListener('keydown', (e) => (e.key === 'Enter' ? done(true) : e.key === 'Escape' && done(false)));
    input.addEventListener('blur', () => done(true));
  }

  function askTrash() {
    if (!current) return;
    const keep = [...el.tools.children];
    const yes = h('button', { class: 'btn danger small', onclick: async () => {
      const rel = current;
      await api().trash(rel);
      current = null;
      el.tools.replaceChildren(...keep);
      await refresh(false);
      toast('Moved to the vault’s .trash folder. Nothing was deleted.');
    } }, 'Move to trash');
    const no = h('button', { class: 'btn ghost small', onclick: () => el.tools.replaceChildren(...keep) }, 'Keep');
    el.tools.replaceChildren(h('span', { class: 'nm-state' }, 'Move this note to the trash folder?'), yes, no);
  }

  function onKey(e) {
    if (!root || root.closest('.view').classList.contains('hidden')) return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === 's') {
      e.preventDefault();
      saveNow();
    } else if (mod && e.key.toLowerCase() === 'e') {
      e.preventDefault();
      setMode(mode === 'edit' ? 'read' : 'edit');
    } else if (mod && e.key.toLowerCase() === 'f' && mode !== 'edit') {
      e.preventDefault();
      el.search.focus();
    }
  }
  document.addEventListener('keydown', onKey);

  return {
    mount,
    refresh,
    open,
    openWiki,
    get index() {
      return idx;
    },
    get dir() {
      return dir;
    },
    mounted: () => !!root,
  };
})();
window.Notes = Notes;
