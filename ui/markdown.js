'use strict';
// Small, safe Markdown renderer: everything is HTML-escaped first, then a known set of
// constructs becomes tags again. Covers what agents, notes and the guide use: front matter
// (hidden), headings, lists and task lists, tables, code blocks, quotes, rules, bold/italic,
// inline code, links and [[wikilinks]] (with #heading and |shown text).
(function () {
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const slug = (s) => s.toLowerCase().replace(/<[^>]+>/g, '').replace(/&[a-z]+;/g, '').replace(/[^\w]+/g, '-').replace(/^-|-$/g, '');

  function inline(s) {
    const codes = [];
    s = s.replace(/`([^`]+)`/g, (_, c) => `\u0000${codes.push(c) - 1}\u0000`);
    s = s
      .replace(/\[\[([^\]|#\n]+)(#[^\]|\n]*)?(?:\|([^\]\n]+))?\]\]/g, (_, target, heading, text) => `<a href="#" class="wikilink" data-wiki="${target.trim()}">${(text || target + (heading || '')).trim()}</a>`)
      .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" class="extlink" data-ext="1">$1</a>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?!\w)/g, '$1<em>$2</em>')
      .replace(/(^|[^_\w])_([^_\s][^_]*?)_(?!\w)/g, '$1<em>$2</em>');
    return s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${codes[i]}</code>`);
  }

  const LIST = /^(\s*)([-*+]|\d+\.)\s+/;

  function render(src, opts = {}) {
    let text = String(src || '').replace(/\r\n/g, '\n');
    if (!opts.keepFrontMatter) text = text.replace(/^---\n[\s\S]*?\n---\n?/, '');
    const lines = esc(text).split('\n');
    const out = [];
    let i = 0;
    let para = [];
    const flush = () => {
      if (para.length) out.push(`<p>${inline(para.join(' '))}</p>`);
      para = [];
    };
    while (i < lines.length) {
      const line = lines[i];
      if (/^```/.test(line)) {
        flush();
        const lang = line.slice(3).trim();
        const buf = [];
        i++;
        while (i < lines.length && !/^```/.test(lines[i])) buf.push(lines[i++]);
        i++;
        out.push(`<pre${lang ? ` data-lang="${lang}"` : ''}><code>${buf.join('\n')}</code></pre>`);
        continue;
      }
      const hd = line.match(/^(#{1,5})\s+(.*)$/);
      if (hd) {
        flush();
        const lvl = hd[1].length;
        const inner = inline(hd[2]);
        out.push(`<h${lvl} id="${slug(hd[2])}">${inner}</h${lvl}>`);
        i++;
        continue;
      }
      if (/^\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\|[\s:|-]+\|\s*$/.test(lines[i + 1])) {
        flush();
        const cells = (l) => l.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => inline(c.trim().replace(/\\\|/g, '|')));
        const head = cells(line);
        i += 2;
        const rows = [];
        while (i < lines.length && /^\|.*\|\s*$/.test(lines[i])) rows.push(cells(lines[i++]));
        out.push(`<table><thead><tr>${head.map((c) => `<th>${c}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table>`);
        continue;
      }
      if (LIST.test(line)) {
        flush();
        const ordered = /^\s*\d+\./.test(line);
        const items = [];
        while (i < lines.length && LIST.test(lines[i])) {
          let item = lines[i].replace(LIST, '');
          i++;
          while (i < lines.length && /^\s{2,}\S/.test(lines[i]) && !LIST.test(lines[i])) item += ' ' + lines[i++].trim();
          const task = item.match(/^\[( |x|X)\]\s+(.*)$/);
          items.push(task ? `<li class="task"><span class="box${task[1].trim() ? ' done' : ''}"></span>${inline(task[2])}</li>` : `<li>${inline(item)}</li>`);
        }
        out.push(ordered ? `<ol>${items.join('')}</ol>` : `<ul>${items.join('')}</ul>`);
        continue;
      }
      if (/^&gt;\s?/.test(line)) {
        flush();
        const buf = [];
        while (i < lines.length && /^&gt;\s?/.test(lines[i])) buf.push(lines[i++].replace(/^&gt;\s?/, ''));
        out.push(`<blockquote>${inline(buf.join(' '))}</blockquote>`);
        continue;
      }
      if (/^(---+|\*\*\*+)\s*$/.test(line)) {
        flush();
        out.push('<hr>');
        i++;
        continue;
      }
      if (!line.trim()) {
        flush();
        i++;
        continue;
      }
      para.push(line.trim());
      i++;
    }
    flush();
    return out.join('\n');
  }

  window.renderMarkdown = render;
})();
