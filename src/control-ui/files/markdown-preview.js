/* The rendered view of a Markdown file in the file editor (files/editor.js): GitHub-flavoured Markdown parsed by marked, cleaned by
 * DOMPurify and drawn in the shared .cv-markdown look. Relative links open the file in the editor and relative pictures and videos are read through the
 * project files API; pictures and videos of https sites load from there, as the page's Content-Security-Policy allows. The text comes from any repository, so nothing of its own HTML that the app reads (ids, classes, data attributes,
 * styles, form controls) reaches the page. */
(function () {
  'use strict';
  const t = value => globalThis.AIWSI18n.text(value);
  const { esc } = window.AIWSUI;
  const isMarkdown = path => /\.(?:md|markdown|mdown|mkdn?)$/i.test(path);
  // Data about the document (as in skills and agents) in front of its text; a first line of dashes alone is a rule.
  const frontMatter = /^\uFEFF?---[ \t]*\r?\n(?=[\w-]+[ \t]*:)([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
  const external = /^(?:https?:|mailto:|\/\/)/i;
  // GitHub shows the address of an uploaded video as a player when it stands alone in a paragraph; the address names no file type.
  const videoAddress = /^https:\/\/(?:github\.com\/user-attachments\/assets\/[\w-]+$|[^?#]+\.(?:mp4|m4v|webm|mov|ogv)(?:[?#]|$))/i;
  /** The https address of a picture or video of another site; '' for any other source, which the page does not load. */
  const remoteAddress = source => { const address = source.startsWith('//') ? `https:${source}` : source; return /^https:\/\//i.test(address) ? address : ''; };
  /** The project path a link or picture of the file at `from` names; null when it names no file of the project. */
  function projectPath(from, reference) {
    let target = reference.replace(/[?#].*$/, '').replace(/\\/g, '/');
    try { target = decodeURIComponent(target); } catch { /* A stray % is part of the name. */ }
    if (!target || /^[a-z][a-z\d+.-]*:/i.test(target)) return null;
    const parts = target.startsWith('/') ? [] : from.split('/').slice(0, -1);
    for (const part of target.split('/')) {
      if (part === '..') { if (!parts.length) return null; parts.pop(); } else if (part && part !== '.') parts.push(part);
    }
    return parts.join('/') || null;
  }
  /** GitHub's anchor of a heading; a repeated one gets a number. */
  function anchor(text, taken) {
    const base = text.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');
    let name = base;
    for (let number = 1; taken.has(name); number++) name = `${base}-${number}`;
    return name;
  }
  /** What stands for a picture or video that is not shown: a link to it, or its name alone inside another link. */
  function mediaLink(media, address, label) {
    const link = document.createElement(external.test(address) && !media.closest('a') ? 'a' : 'span');
    if (link.localName === 'a') { link.href = address; link.target = '_blank'; link.rel = 'noopener noreferrer'; }
    link.textContent = label; return link;
  }
  /** A link that opens a project file in the editor. */
  function fileLink(file) { const link = document.createElement('a'); link.href = '#'; link.dataset.previewFile = link.title = link.textContent = file; return link; }
  /** A player that `link()` replaces when it cannot play its video. It loads once it is in the page (markdownView). */
  function player(link) {
    const video = document.createElement('video'); video.controls = true; video.preload = 'none';
    video.addEventListener('error', () => video.replaceWith(link(video)), { once: true });
    return video;
  }
  function remotePlayer(address) { const video = player(() => mediaLink(video, address, address)); video.src = address; return video; }
  /** A text's rendered nodes and the elements its `#` links lead to. */
  function render(text, path) {
    const front = frontMatter.exec(text), anchors = new Map();
    const html = window.marked.parse(front ? text.slice(front[0].length) : text, { gfm: true, breaks: false, headerIds: false, mangle: false });
    const body = window.DOMPurify.sanitize(`${front ? `<pre><code class="language-yaml">${esc(front[1])}</code></pre>` : ''}${html}`, {
      USE_PROFILES: { html: true }, RETURN_DOM_FRAGMENT: true, ALLOW_DATA_ATTR: false,
      FORBID_TAGS: ['style', 'form', 'button', 'textarea', 'select', 'option', 'dialog', 'audio'], FORBID_ATTR: ['style', 'srcset', 'popover', 'autoplay'],
    });
    const all = selector => [...body.querySelectorAll(selector)];
    for (const code of all('pre>code')) { const language = /(?:^|\s)language-(\S+)/.exec(code.className)?.[1]; if (language) code.parentElement.dataset.language = language; }
    for (const node of all('[id],[name],[class]')) {
      for (const name of [node.id, node.getAttribute('name')]) if (name && !anchors.has(name)) anchors.set(name, node);
      for (const name of ['id', 'name', 'class']) node.removeAttribute(name);
    }
    for (const box of all('input')) {
      const item = box.type === 'checkbox' && box.closest('li');
      if (item && !item.dataset.checked) {
        const mark = document.createElement('span'); mark.className = 'cv-check'; mark.setAttribute('aria-hidden', 'true'); mark.textContent = box.checked ? '✓' : '';
        item.className = 'cv-task'; item.dataset.checked = String(box.checked); item.prepend(mark);
      }
      box.remove();
    }
    // The page has its own h1 and h2, so a document's headings start two levels lower, as in the console.
    for (const heading of all('h1,h2,h3,h4,h5,h6')) {
      const level = Number(heading.localName[1]), lower = document.createElement(`h${Math.min(level + 2, 6)}`), align = heading.getAttribute('align');
      lower.className = `cv-h${level}`; if (align) lower.setAttribute('align', align);
      lower.append(...heading.childNodes); heading.replaceWith(lower);
      for (const [name, node] of anchors) if (node === heading) anchors.set(name, lower);
      anchors.set(anchor(lower.textContent, anchors), lower);
    }
    for (const list of all('ul,ol')) list.className = 'cv-list';
    for (const block of all('pre')) block.className = 'cv-code';
    for (const table of all('table')) {
      const wrap = document.createElement('div'); wrap.className = 'cv-table-wrap'; table.className = 'cv-table'; table.replaceWith(wrap); wrap.append(table);
      for (const cell of table.querySelectorAll('[align]')) cell.style.textAlign = cell.getAttribute('align');
    }
    for (const video of all('video')) {
      const source = video.getAttribute('src') || video.querySelector('source[src]')?.getAttribute('src') || '', address = remoteAddress(source), file = !external.test(source) && projectPath(path, source);
      if (address) video.replaceWith(remotePlayer(address));
      else if (file) { const own = player(() => fileLink(file)); own.dataset.previewVideo = file; video.replaceWith(own); }
      else video.replaceWith(mediaLink(video, source, t('Video')));
    }
    for (const source of all('source')) source.remove();
    for (const link of all('p>a[href]:only-child')) {
      const address = link.getAttribute('href');
      if (videoAddress.test(address) && link.parentElement.textContent.trim() === address) link.replaceWith(remotePlayer(address));
    }
    for (const link of all('a[href]')) {
      const href = link.getAttribute('href'), file = !external.test(href) && !href.startsWith('#') && projectPath(path, href);
      if (external.test(href)) { link.target = '_blank'; link.rel = 'noopener noreferrer'; continue; }
      if (href.startsWith('#')) link.dataset.previewAnchor = href.slice(1); else if (file) { link.dataset.previewFile = file; link.title ||= file; } else { link.removeAttribute('href'); continue; }
      link.setAttribute('href', '#');
    }
    for (const picture of all('img')) {
      const source = picture.getAttribute('src') || '', file = !external.test(source) && projectPath(path, source);
      if (/^data:image\//i.test(source)) continue;
      picture.removeAttribute('src');
      if (file) { picture.dataset.previewImage = file; continue; }
      const address = remoteAddress(source), replace = () => picture.replaceWith(mediaLink(picture, source, picture.alt || t('Görsel')));
      if (address) { picture.addEventListener('error', replace, { once: true }); picture.src = address; } else replace();
    }
    return { body, anchors };
  }

  /**
   * A Markdown view inside `element`. `read(path)` resolves a project file as the files API returns it and `open(path)` opens one.
   * `show(path, text)` draws a file and keeps its reading position: at once for another file, shortly after the last change while its text is
   * being edited.
   */
  function markdownView(element, { read, open }) {
    const positions = new Map();
    let shown = { path: '', text: null }, wanted = shown, timer = 0, anchors = new Map(), pictures = new Map();
    /** A project picture as a data URL; an SVG file is read as text. */
    const picture = path => {
      if (!pictures.has(path)) pictures.set(path, read(path).then(file => file.image || (/\.svg$/i.test(path) && file.content ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(file.content)}` : '')).catch(() => ''));
      return pictures.get(path);
    };
    async function draw() {
      clearTimeout(timer); timer = 0;
      try { await window.AIWSUI.loadVendors('markdown-preview-assets', Boolean(window.marked && window.DOMPurify)); } catch { /* Reported below. */ }
      if (wanted === shown) return;
      const { path, text } = wanted, article = document.createElement('article');
      if (path !== shown.path) pictures = new Map();
      article.className = 'cv-markdown';
      if (window.marked && window.DOMPurify) { const drawn = render(text, path); anchors = drawn.anchors; article.append(drawn.body); shown = wanted; }
      else { article.textContent = t('Önizleme yüklenemedi.'); wanted = shown; }
      for (const image of article.querySelectorAll('[data-preview-image]')) void picture(image.dataset.previewImage).then(source => { if (source) image.src = source; else image.alt ||= t('Görsel açılamadı'); });
      // A video that is still in the text keeps its player, so an edit neither stops nor loads it again.
      const nameOf = video => video.dataset.previewVideo || video.src, players = new Map([...element.querySelectorAll('video')].map(video => [nameOf(video), video]));
      for (const video of article.querySelectorAll('video')) {
        const name = nameOf(video), kept = players.get(name);
        if (kept) { players.delete(name); video.replaceWith(kept); continue; }
        video.preload = 'metadata';
        if (video.dataset.previewVideo) void read(name).then(file => { if (!file.url) throw new Error(name); video.src = file.url; }).catch(() => video.dispatchEvent(new Event('error')));
      }
      element.replaceChildren(article); element.scrollTop = positions.get(path) || 0;
    }
    element.addEventListener('scroll', () => { if (shown.path && !element.hidden) positions.set(shown.path, element.scrollTop); });
    element.addEventListener('click', event => {
      const link = event.target.closest('[data-preview-anchor],[data-preview-file]'); if (!link) return;
      event.preventDefault();
      if (link.dataset.previewFile) { open(link.dataset.previewFile); return; }
      let name = link.dataset.previewAnchor; try { name = decodeURIComponent(name); } catch { /* A stray % is part of the name. */ }
      if (name) (anchors.get(name) || anchors.get(name.toLowerCase()))?.scrollIntoView({ block: 'start' }); else element.scrollTop = 0;
    });
    function show(path, text) {
      if (wanted.path === path && wanted.text === text) { if (shown === wanted) element.scrollTop = positions.get(path) || 0; return; }
      const editing = shown.path === path; wanted = { path, text };
      if (!editing) void draw(); else timer ||= setTimeout(draw, 150);
    }
    return { show, forget: path => positions.delete(path) };
  }
  Object.assign(window.AIWSFiles, { isMarkdown, markdownView });
})();
