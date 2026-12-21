/* The file editor of a project's Editor tab: files opened from the explorer, as tabs over Monaco editors in editor groups that
 * split the tab side by side or one above the other (ui/split-layout.js). Monaco does the editing itself (syntax colours, line numbers, find and replace, undo); this file loads it on first use, derives its theme
 * from the AIWS tokens, and reads and saves files through the project files API. A save carries the version that was read,
 * so a file an agent or another program changed meanwhile is never overwritten without asking. */
(function () {
  'use strict';
  const t = value => globalThis.AIWSI18n.text(value);
  const { esc, icon, tabStep, copyText, splitLayout } = window.AIWSUI;
  const { showMenu, revealLabel, fileIcon, isMarkdown, markdownView } = window.AIWSFiles;
  const monacoBase = '/vendor/monaco/vs';
  // Monaco colour → the AIWS token it takes its value from (styles.css).
  const themeTokens = {
    'editor.background': '--ground', 'editor.foreground': '--ink', 'editorGutter.background': '--ground', 'editorCursor.foreground': '--ink-strong',
    'editorLineNumber.foreground': '--faint', 'editorLineNumber.activeForeground': '--ink', 'editor.lineHighlightBackground': '--surface', 'editor.lineHighlightBorder': '--surface',
    'editor.selectionBackground': '--terminal-selection', 'editor.inactiveSelectionBackground': '--selection', 'editorIndentGuide.background1': '--line', 'editorIndentGuide.activeBackground1': '--line-strong',
    'editorWidget.background': '--popover', 'editorWidget.foreground': '--ink', 'editorWidget.border': '--line-strong', 'editorHoverWidget.background': '--popover', 'editorHoverWidget.border': '--line-strong',
    'editorSuggestWidget.background': '--popover', 'editorSuggestWidget.border': '--line-strong', 'editorSuggestWidget.selectedBackground': '--raised',
    'input.background': '--input', 'input.foreground': '--ink', 'input.border': '--line-strong', 'inputOption.activeBorder': '--accent', 'focusBorder': '--accent',
    'list.hoverBackground': '--surface-hover', 'list.activeSelectionBackground': '--raised', 'list.activeSelectionForeground': '--ink-strong',
    'menu.background': '--popover', 'menu.foreground': '--ink', 'menu.selectionBackground': '--raised', 'menu.selectionForeground': '--ink-strong', 'menu.border': '--line-strong',
    'scrollbarSlider.background': '--line-strong', 'scrollbarSlider.hoverBackground': '--faint', 'scrollbarSlider.activeBackground': '--muted', 'editorOverviewRuler.border': '--line',
    'editorLink.activeForeground': '--link', 'editorError.foreground': '--tone-failed', 'editorWarning.foreground': '--tone-needs',
    'editorBracketHighlight.foreground1': '--syntax-property', 'editorBracketHighlight.foreground2': '--syntax-keyword', 'editorBracketHighlight.foreground3': '--syntax-type',
  };
  // Monaco token scopes → [AIWS token in styles.css, optional fontStyle].
  const syntaxRules = [
    ['comment', '--syntax-comment', 'italic'],
    ['keyword', '--syntax-keyword'], ['keyword.flow', '--syntax-keyword'], ['keyword.control', '--syntax-keyword'],
    ['storage', '--syntax-keyword'], ['storage.type', '--syntax-keyword'], ['modifier', '--syntax-keyword'],
    ['string', '--syntax-string'], ['string.value.json', '--syntax-string'], ['string.yaml', '--syntax-string'],
    ['attribute.value', '--syntax-string'], ['attribute.value.html', '--syntax-string'], ['attribute.value.xml', '--syntax-string'], ['inserted', '--syntax-string'],
    ['string.escape', '--syntax-regexp'], ['regexp', '--syntax-regexp'], ['string.regexp', '--syntax-regexp'],
    ['annotation', '--syntax-regexp'], ['decorator', '--syntax-regexp'], ['meta', '--syntax-regexp'], ['meta.preprocessor', '--syntax-regexp'],
    ['number', '--syntax-number'], ['number.hex', '--syntax-number'], ['number.float', '--syntax-number'],
    ['constant', '--syntax-number'], ['constant.numeric', '--syntax-number'], ['constant.language', '--syntax-number'], ['boolean', '--syntax-number'],
    ['attribute.value.number', '--syntax-number'], ['attribute.value.unit', '--syntax-number'],
    ['type', '--syntax-type'], ['type.identifier', '--syntax-type'], ['entity.name.type', '--syntax-type'], ['support.type', '--syntax-type'], ['namespace', '--syntax-type'],
    ['entity.name.function', '--syntax-function'], ['support.function', '--syntax-function'], ['predefined', '--syntax-function'],
    ['keyword.md', '--syntax-function', 'bold'], ['strong', '--syntax-function', 'bold'],
    ['variable', '--syntax-variable'], ['variable.predefined', '--syntax-variable'], ['variable.parameter', '--syntax-variable'], ['identifier', '--syntax-variable'],
    ['variable.source', '--syntax-regexp'], ['emphasis', '--syntax-variable', 'italic'],
    ['string.key.json', '--syntax-property'], ['string.link', '--syntax-property'], ['key', '--syntax-property'], ['property', '--syntax-property'],
    ['attribute.name', '--syntax-property'], ['attribute.name.css', '--syntax-property'], ['attribute.name.html', '--syntax-property'], ['attribute.name.xml', '--syntax-property'],
    ['operator', '--syntax-operator'], ['delimiter', '--syntax-operator'], ['delimiter.bracket', '--syntax-operator'],
    ['delimiter.html', '--syntax-operator'], ['delimiter.xml', '--syntax-operator'], ['punctuation', '--syntax-operator'],
    ['tag', '--syntax-tag'], ['metatag', '--syntax-tag'], ['metatag.content.html', '--syntax-tag'], ['metatag.html', '--syntax-tag'], ['metatag.xml', '--syntax-tag'], ['deleted', '--syntax-tag'],
    ['invalid', '--syntax-invalid'],
  ];
  /** Normalizes a computed CSS colour (rgb/rgba or hex) into the #rrggbb(aa) form Monaco expects. */
  function hexColor(value) {
    const raw = String(value || '').trim();
    if (/^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(raw)) return raw.toLowerCase();
    if (/^#[0-9a-f]{3,4}$/i.test(raw)) return `#${raw.slice(1).split('').map(char => char + char).join('').toLowerCase()}`;
    const match = /^rgba?\(([^)]+)\)$/.exec(raw);
    if (!match) return null;
    const [red, green, blue, alpha = 1] = match[1].split(/[\s,/]+/).filter(Boolean).map(Number);
    if ([red, green, blue, alpha].some(Number.isNaN)) return null;
    const hex = number => Math.round(number).toString(16).padStart(2, '0');
    return `#${hex(red)}${hex(green)}${hex(blue)}${alpha < 1 ? hex(alpha * 255) : ''}`;
  }
  /** A token's colour as the hex Monaco expects; the browser resolves whatever notation the theme wrote it in. */
  function tokenColor(probe, rootStyle, token) {
    probe.style.color = '';
    probe.style.color = `var(${token})`;
    return hexColor(getComputedStyle(probe).color) || hexColor(rootStyle.getPropertyValue(token));
  }
  function applyTheme(monaco) {
    const probe = document.createElement('span'), rootStyle = getComputedStyle(document.documentElement), colors = {}, rules = [], resolved = new Map();
    probe.hidden = true; document.body.append(probe);
    const resolve = token => {
      if (!resolved.has(token)) resolved.set(token, tokenColor(probe, rootStyle, token));
      return resolved.get(token);
    };
    for (const [name, token] of Object.entries(themeTokens)) { const color = resolve(token); if (color) colors[name] = color; }
    for (const [scope, token, fontStyle] of syntaxRules) {
      const color = resolve(token);
      if (color) rules.push({ token: scope, foreground: color.slice(1, 7), ...(fontStyle ? { fontStyle } : {}) });
    }
    probe.remove();
    const scheme = String(rootStyle.colorScheme || '');
    const light = scheme ? scheme.includes('light') : document.documentElement.dataset.theme === 'light';
    monaco.editor.defineTheme('aiws', { base: light ? 'vs' : 'vs-dark', inherit: true, rules, colors });
    monaco.editor.setTheme('aiws');
  }
  // Lightweight Monarch tokenizers for common developer formats Monaco does not ship out of the box.
  const extraLanguages = [
    {
      id: 'toml', extensions: ['.toml'], filenames: ['Cargo.lock', 'uv.lock', 'poetry.lock'],
      tokenizer: {
        root: [
          [/#.*$/, 'comment'],
          [/^\s*\[\[[^\]]+\]\]/, 'type'],
          [/^\s*\[[^\]]+\]/, 'type'],
          [/"""/, 'string', '@multiDouble'],
          [/'''/, 'string', '@multiSingle'],
          [/"([^"\\]|\\.)*"/, 'string'],
          [/'[^']*'/, 'string'],
          [/\b(true|false)\b/, 'boolean'],
          [/\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?)?\b/, 'number'],
          [/\b(0x[0-9a-fA-F_]+|0o[0-7_]+|0b[01_]+|[+-]?\d[\d_]*(\.[\d_]+)?([eE][+-]?[\d_]+)?)\b/, 'number'],
          [/([A-Za-z0-9_.-]+)(\s*)(=)/, ['key', '', 'operator']],
          [/[[\]{}=,.]/, 'delimiter'],
        ],
        multiDouble: [[/"""/, 'string', '@pop'], [/\\./, 'string.escape'], [/[^"\\]+|"/, 'string']],
        multiSingle: [[/'''/, 'string', '@pop'], [/[^']+/, 'string'], [/'/, 'string']],
      },
    },
    {
      id: 'dotenv', extensions: ['.env'], filenamePatterns: ['^\\.env(\\..+)?$'],
      tokenizer: {
        root: [
          [/^\s*#.*$/, 'comment'],
          [/^(\s*)(export)(\s+)([A-Za-z_][A-Za-z0-9_.-]*)(\s*)(=)/, ['', 'keyword', '', 'key', '', 'operator']],
          [/^(\s*)([A-Za-z_][A-Za-z0-9_.-]*)(\s*)(=)/, ['', 'key', '', 'operator']],
          [/"([^"\\]|\\.)*"/, 'string'],
          [/'[^']*'/, 'string'],
          [/\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*/, 'variable'],
          [/\b(true|false)\b/i, 'boolean'],
          [/\b\d+(\.\d+)?\b/, 'number'],
          [/#.*$/, 'comment'],
        ],
      },
    },
    {
      id: 'makefile', extensions: ['.mk', '.mak'], filenames: ['Makefile', 'GNUmakefile', 'makefile'],
      tokenizer: {
        root: [
          [/#.*$/, 'comment'],
          [/^\s*(ifeq|ifneq|ifdef|ifndef|else|endif|include|-include|sinclude|define|endef|export|unexport|override|vpath)\b/, 'keyword'],
          [/^([A-Za-z0-9_./%-]+)(\s*)(:(?!=))/, ['entity.name.function', '', 'operator']],
          [/^([A-Za-z0-9_.-]+)(\s*)([:?+]?=)/, ['key', '', 'operator']],
          [/\$\([^)]+\)|\$\{[^}]+\}|\$[@<^*+?]/, 'variable'],
          [/"([^"\\]|\\.)*"/, 'string'],
          [/'[^']*'/, 'string'],
        ],
      },
    },
    {
      id: 'diff', extensions: ['.diff', '.patch'],
      tokenizer: {
        root: [
          [/^(diff --git|index |new file mode|deleted file mode|rename from|rename to|--- |\+\+\+ ).*$/, 'meta'],
          [/^@@.*@@.*$/, 'keyword'],
          [/^\+.*$/, 'inserted'],
          [/^-.*$/, 'deleted'],
        ],
      },
    },
  ];
  // Filenames and extensions that map cleanly onto a registered Monaco language when Monaco's default lookup yields plaintext.
  const languageAliases = [
    [/^(dockerfile|containerfile)(\..+)?$/i, 'dockerfile'],
    [/\.jsonc$/i, 'json'],
    [/^\.(eslintrc|prettierrc|babelrc|swcrc|hintrc|jshintrc)$/i, 'json'],
    [/\.(vue|svelte|astro)$/i, 'html'],
    [/\.(zsh|ksh)$/i, 'shell'],
    [/^\.(bashrc|zshrc|bash_profile|zprofile|profile)$/i, 'shell'],
    [/\.(conf|cfg|cnf)$/i, 'ini'],
    [/^\.(editorconfig|npmrc|yarnrc|gitignore|dockerignore|npmignore|eslintignore|prettierignore|gitattributes)$/i, 'ini'],
    [/\.gradle$/i, 'java'],
    [/^\.env(\..+)?$/i, 'dotenv'],
    [/^(gnu)?makefile$/i, 'makefile'],
    [/\.(mk|mak)$/i, 'makefile'],
    [/\.toml$/i, 'toml'],
    [/^(cargo|uv|poetry)\.lock$/i, 'toml'],
    [/\.(diff|patch)$/i, 'diff'],
  ];
  const shebangLanguages = [
    [/^#!.*\b(ba|z|k|a)?sh\b/, 'shell'],
    [/^#!.*\b(node|deno|bun)\b/, 'javascript'],
    [/^#!.*\bpython[0-9.]*\b/, 'python'],
    [/^#!.*\bruby\b/, 'ruby'],
    [/^#!.*\bpwsh\b/, 'powershell'],
  ];
  function registerLanguages(monaco) {
    if (!monaco.languages?.register || !monaco.languages?.setMonarchTokensProvider) return;
    const known = new Set((monaco.languages.getLanguages?.() || []).map(item => item.id));
    for (const language of extraLanguages) {
      if (known.has(language.id)) continue;
      monaco.languages.register({ id: language.id, extensions: language.extensions, filenames: language.filenames, filenamePatterns: language.filenamePatterns });
      monaco.languages.setMonarchTokensProvider(language.id, { tokenizer: language.tokenizer });
    }
  }
  /** Language id for files Monaco's built-in URI lookup would leave as plaintext; returns undefined when Monaco already knows the file. */
  function languageFor(monaco, filePath, content = '') {
    const name = String(filePath || '').split(/[\\/]/).pop() || '', lower = name.toLowerCase();
    const languages = monaco.languages?.getLanguages?.();
    if (Array.isArray(languages)) {
      const known = new Set(languages.map(item => item.id));
      const matched = languages.some(item => item.id !== 'plaintext' && (
        item.filenames?.some(candidate => candidate.toLowerCase() === lower) ||
        item.extensions?.some(ext => lower.endsWith(ext.toLowerCase())) ||
        item.filenamePatterns?.some(pattern => new RegExp(pattern, 'i').test(name))
      ));
      if (matched) return undefined;
      for (const [pattern, id] of languageAliases) if (pattern.test(name) && known.has(id)) return id;
      const firstLine = String(content || '').split(/\r?\n/, 1)[0];
      if (firstLine.startsWith('#!')) for (const [pattern, id] of shebangLanguages) if (pattern.test(firstLine) && known.has(id)) return id;
      return undefined;
    }
    for (const [pattern, id] of languageAliases) if (pattern.test(name)) return id;
    const firstLine = String(content || '').split(/\r?\n/, 1)[0];
    if (firstLine.startsWith('#!')) for (const [pattern, id] of shebangLanguages) if (pattern.test(firstLine)) return id;
    return undefined;
  }
  let monacoLoading = null;
  /** Monaco, loaded with its own AMD loader the first time a file is opened; later calls share the same promise. */
  function loadMonaco() {
    monacoLoading ??= (async () => {
      if (window.monaco?.editor) return window.monaco;
      // Monaco's own texts (find widget, menus) come from the language file loaded before it; without one they are English.
      if (globalThis.AIWSI18n.language === 'tr') await window.AIWSUI.loadAsset(`${monacoBase}/nls/lang/tr.js`).catch(() => {});
      await window.AIWSUI.installAmd(`${monacoBase}/loader.js`).catch(() => { throw new Error(t('Editör yüklenemedi.')); });
      window.require.config({ paths: { vs: monacoBase } });
      await new Promise((resolve, reject) => window.require(['vs/editor/editor.main'], resolve, () => reject(new Error(t('Editör yüklenemedi.')))));
      return window.monaco;
    })().then(monaco => {
      // A file is open on its own, without its project: only its syntax is checked, so imports do not show as errors.
      for (const name of ['typescriptDefaults', 'javascriptDefaults']) monaco.languages.typescript?.[name]?.setDiagnosticsOptions({ noSemanticValidation: true });
      monaco.languages.json?.jsonDefaults?.setDiagnosticsOptions?.({ allowComments: true, trailingCommas: 'ignore' });
      registerLanguages(monaco);
      applyTheme(monaco);
      // The theme switch and plugin themes change attributes of the root element.
      if (typeof MutationObserver === 'function') new MutationObserver(() => applyTheme(monaco)).observe(document.documentElement, { attributes: true });
      return monaco;
    });
    monacoLoading.catch(() => { monacoLoading = null; });
    return monacoLoading;
  }
  const megabytes = bytes => `${(bytes / 1048576).toFixed(1)} MB`;

  // How a Markdown file is shown: its text, as it opens, the text with the rendered view beside it, or the rendered view alone.
  const markdownModes = [['text', 'pencil', 'Düzenle'], ['split', 'columns', 'Yan yana'], ['preview', 'eye', 'Önizleme']];
  /** How far down something is scrolled, from 0 to 1; the text and its rendered view differ in height. */
  const scrolled = (top, room) => room > 0 ? top / room : 0;

  const layoutKey = projectId => `aiws.editor-layout.${projectId}`;
  /** The editor a project left open: its group tree, each group's files, shown file and Markdown files with a rendered view, the focused group and the pinned files. */
  function savedLayout(projectId) {
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(layoutKey(projectId)) || 'null'); } catch { saved = null; }
    if (!saved || typeof saved !== 'object') return null;
    let layout = splitLayout.parse(saved.layout);
    const groups = [];
    // A group without files is left out of the tree.
    for (const id of splitLayout.ids(layout)) {
      const record = saved.groups?.[id], paths = [...new Set(Array.isArray(record?.files) ? record.files.filter(path => typeof path === 'string' && path) : [])];
      if (paths.length) groups.push({ id, paths, active: paths.includes(record.active) ? record.active : paths[0], modes: Object.entries(record.modes || {}).filter(([path, mode]) => paths.includes(path) && isMarkdown(path) && ['split', 'preview'].includes(mode)) }); else layout = splitLayout.remove(layout, id);
    }
    if (!groups.length) return null;
    return { layout, groups, active: groups.some(group => group.id === saved.active) ? saved.active : groups[0].id, pinned: Array.isArray(saved.pinned) ? saved.pinned.filter(path => typeof path === 'string') : [] };
  }
  /** Whether a project left files open in its editor; the page then brings the editor back. */
  const hasSavedEditor = projectId => Boolean(savedLayout(projectId));

  /**
   * The editor: its files in editor groups side by side, like VS Code. Each group has its own tab strip and Monaco editor; a file
   * open in several groups shares one model, so its text and unsaved changes are the same everywhere. The groups are a split
   * tree of AIWSUI.splitLayout: dragging a tab onto a side of a group splits that group, onto its middle or tab strip moves the
   * tab there. The tree and the open files are saved per project and come back with the page.
   * `confirm(title, message, { confirmLabel, danger, alternativeLabel })` asks in the app's dialog and resolves true, 'alternative'
   * or false; `onChange` runs when the set of open files or whether any of them is unsaved changes; `onShow(path)` runs when another file
   * becomes the shown one of the focused group ('' for none); `onReveal(path)` shows a file in the files panel.
   */
  function createEditor({ projectId, api, toast, error, confirm, onChange, onShow, onReveal }) {
    const element = document.createElement('section');
    element.className = 'file-editor'; element.setAttribute('aria-label', t('Dosya editörü'));
    const url = `/projects/${encodeURIComponent(projectId)}/files`, files = new Map(), groups = new Map(), memo = { key: '' };
    const lines = typeof ResizeObserver === 'function' ? new ResizeObserver(entries => { for (const { target } of entries) { const group = groupOf(target); if (group) { placeLines(group); revealTab(group); } } }) : null;
    let layout = null, activeGroup = '', groupCount = 0, monaco = null, summary = '0|false', stored = null, shown = '';

    const dirty = file => Boolean(file.model) && file.model.getAlternativeVersionId() !== file.savedId;
    /** How a group shows a file: 'text', 'split' or 'preview'; only Markdown has a rendered view. */
    const modeOf = (group, file) => file?.model && isMarkdown(file.path) ? group.modes.get(file.path) || 'text' : 'text';
    /** The tree a divider belongs to: the two sides of a Markdown file, or the editor groups. */
    const dividedBy = node => node.closest?.('.file-editor-panes') ? groupOf(node).sides : layout;
    const hasUnsaved = () => [...files.values()].some(dirty);
    const read = path => api(`${url}/content?${new URLSearchParams({ path })}`);
    const groupOrder = () => splitLayout.ids(layout).map(id => groups.get(id));
    const groupOf = node => groups.get(node?.closest?.('[data-editor-group]')?.dataset.editorGroup);
    const focusedGroup = () => groups.get(activeGroup) || groupOrder()[0];
    /** The groups that show a file. */
    const holders = path => groupOrder().filter(group => group.paths.includes(path));
    /** A group's files in tab order: pinned tabs first, each part in the order it was opened. */
    const ordered = group => { const list = group.paths.map(path => files.get(path)).filter(Boolean); return [...list.filter(file => file.pinned), ...list.filter(file => !file.pinned)]; };

    function createGroup(id = `g${++groupCount}`) {
      const box = document.createElement('section');
      box.className = 'file-editor-group'; box.dataset.editorGroup = id; box.setAttribute('role', 'group');
      // Monaco sets its theme colours on `monaco-component` elements; its context menu opens in the host, beside the editor, and takes them from there.
      box.innerHTML = `<header class="file-editor-bar"><div class="file-editor-tabs" role="tablist" aria-label="${esc(t('Açık dosyalar'))}"></div><div class="view-tabs file-editor-modes" role="group" aria-label="${esc(t('Markdown görünümü'))}" hidden>${markdownModes.map(([mode, glyph, label]) => `<button type="button" class="view-tab" data-editor-mode="${mode}" title="${esc(t(label))}${mode === 'split' ? '' : ' (Ctrl+Shift+V)'}" aria-label="${esc(t(label))}">${icon(glyph)}<span>${esc(t(label))}</span></button>`).join('')}</div><button type="button" class="button small primary" data-editor-save title="Ctrl+S" disabled>${esc(t('Kaydet'))}</button></header><div class="file-editor-body"><div class="file-editor-host monaco-component" hidden></div><div class="file-editor-message" hidden></div><div class="file-editor-preview" hidden></div><div class="markdown-preview" tabindex="0" role="document" aria-label="${esc(t('Önizleme'))}" hidden></div></div>`;
      const group = { id, element: box, tabs: box.querySelector('.file-editor-tabs'), modeTabs: box.querySelector('.file-editor-modes'), saveButton: box.querySelector('[data-editor-save]'), body: box.querySelector('.file-editor-body'), host: box.querySelector('.file-editor-host'), message: box.querySelector('.file-editor-message'), preview: box.querySelector('.file-editor-preview'), article: box.querySelector('.markdown-preview'), editor: null, paths: [], active: '', views: new Map(), modes: new Map() };
      group.markdown = markdownView(group.article, { read, open: path => followLink(group, path) });
      // The text and its rendered view share the body, with a divider between them when both are shown.
      group.sides = { dir: 'row', children: [{ id: 'text' }, { id: 'view' }], sizes: [.5, .5] };
      group.panes = splitLayout.build(group.sides, side => side === 'text' ? group.host : group.article); splitLayout.applySizes(group.panes, group.sides);
      group.panes.classList.add('file-editor-panes'); group.divider = group.panes.querySelector('.split-resizer'); group.body.prepend(group.panes);
      lines?.observe(group.tabs);
      groups.set(id, group); return group;
    }
    /** Saves the groups and their files for the next page load; an editor without files forgets its layout. */
    function persist() {
      const value = files.size ? JSON.stringify({ layout, groups: Object.fromEntries(groupOrder().map(group => [group.id, { files: group.paths, active: group.active, modes: Object.fromEntries(group.modes) }])), active: activeGroup, pinned: [...files.values()].filter(file => file.pinned).map(file => file.path) }) : null;
      if (value === stored) return; stored = value;
      try { if (value) localStorage.setItem(layoutKey(projectId), value); else localStorage.removeItem(layoutKey(projectId)); } catch { /* Storage may be disabled; the editor then lasts for this page. */ }
    }
    /** The file shown in the focused group; '' while none is open. */
    const shownFile = () => focusedGroup()?.active || '';
    /** Draws the group tree; with more than one group each is named by its place and the focused one is marked. */
    function drawLayout() {
      splitLayout.render(element, layout, id => groups.get(id).element, memo);
      const order = groupOrder(), several = order.length > 1;
      order.forEach((group, index) => {
        group.element.classList.toggle('focused', several && group.id === activeGroup);
        if (several) group.element.setAttribute('aria-label', globalThis.AIWSI18n.format('Editör grubu {number}', { number: index + 1 })); else group.element.removeAttribute('aria-label');
      });
      if (shownFile() !== shown) { shown = shownFile(); onShow?.(shown); }
    }
    function focusGroup(group) { if (activeGroup !== group.id) { activeGroup = group.id; drawLayout(); } }
    function changed() { const next = `${files.size}|${hasUnsaved()}`; if (next !== summary) { summary = next; onChange?.(); } }
    /** Tabs that do not fit continue on further lines. The line of the shown file trades places with the ones under it, so its tab always
     *  opens into the editor; the tabs are moved, not reordered, as another order would break the lines elsewhere. */
    function placeLines(group) {
      const tabs = [...group.tabs.children], tops = [...new Set(tabs.map(tab => tab.offsetTop))], line = tops.indexOf(group.tabs.querySelector('.active')?.offsetTop);
      for (const tab of tabs) {
        const from = tops.indexOf(tab.offsetTop), to = line < 0 || from < line ? from : from === line ? tops.length - 1 : from - 1;
        tab.style.translate = to === from ? '' : `0 ${tops[to] - tops[from]}px`;
      }
    }
    function drawTabs(group) {
      const focused = group.tabs.contains(document.activeElement);
      group.tabs.innerHTML = ordered(group).map(file => {
        const on = file.path === group.active, unsaved = dirty(file); file.shownDirty = unsaved;
        return `<div class="file-editor-tab${on ? ' active' : ''}${file.pinned ? ' pinned' : ''}"><button type="button" class="file-editor-tab-name" role="tab" aria-selected="${on}" tabindex="${on ? 0 : -1}" data-editor-file="${esc(file.path)}" title="${esc(file.path)}"><span class="file-icon file">${fileIcon(file.name)}</span><span class="file-editor-tab-label">${esc(file.name)}</span>${unsaved ? `<span class="ui-dot" data-tone="needs" role="img" aria-label="${esc(t('Kaydedilmemiş değişiklikler'))}"></span>` : ''}</button>${file.pinned
          ? `<button type="button" class="icon-button" data-editor-unpin="${esc(file.path)}" title="${esc(t('Sabitlemeyi kaldır'))}" aria-label="${esc(t('Sabitlemeyi kaldır'))}: ${esc(file.name)}">${icon('pin')}</button>`
          : `<button type="button" class="icon-button" data-editor-close="${esc(file.path)}" title="${esc(t('Dosyayı kapat'))}" aria-label="${esc(t('Dosyayı kapat'))}: ${esc(file.name)}">${icon('x')}</button>`}</div>`;
      }).join('');
      if (focused) group.tabs.querySelector('[aria-selected=true]')?.focus();
      const current = files.get(group.active);
      group.saveButton.disabled = !current || !dirty(current) || Boolean(current.saving); group.saveButton.classList.toggle('is-busy', Boolean(current?.saving));
      group.modeTabs.hidden = !current?.model || !isMarkdown(current.path);
      for (const button of group.modeTabs.children) { const on = button.dataset.editorMode === modeOf(group, current); button.classList.toggle('active', on); button.setAttribute('aria-pressed', String(on)); }
      placeLines(group);
      changed();
    }
    /** Redraws every group that shows a file. */
    function refresh(path) { for (const group of holders(path)) { drawTabs(group); if (group.active === path) showActive(group); } }
    /** Shows a group's active file: its model in the group's editor, or why there is nothing to edit. */
    function showActive(group) {
      const file = files.get(group.active), { host, message, preview } = group;
      const unplayable = file?.status === 'player' && file.failed;
      const text = !file ? '' : unplayable ? t('Bu dosya burada oynatılamıyor.') : file.status === 'loading' ? t('Yükleniyor…') : file.status === 'error' ? file.message
        : file.status === 'large' ? `${t('Bu dosya editörde açılamayacak kadar büyük.')} ${megabytes(file.size)} / ${megabytes(file.limit)}`
        : file.status === 'binary' ? t('Bu dosya metin değil; editörde açılamaz.') : '';
      const image = file?.status === 'image' || file?.status === 'player' && !unplayable, mode = modeOf(group, file);
      message.hidden = !text; host.hidden = !file || Boolean(text) || image || mode === 'preview'; preview.hidden = !image;
      group.article.hidden = Boolean(text) || mode === 'text'; group.divider.hidden = host.hidden || group.article.hidden; group.panes.hidden = host.hidden && group.article.hidden;
      if (!group.article.hidden) group.markdown.show(file.path, file.model.getValue());
      message.innerHTML = text ? `<p>${esc(text)}</p>${unplayable || ['large', 'binary'].includes(file.status) ? `<button type="button" class="button small" data-editor-launch>${esc(t('Varsayılan programla aç'))}</button>` : ''}` : '';
      if (image && preview.dataset.version !== `${file.path}|${file.version}`) {
        preview.dataset.version = `${file.path}|${file.version}`;
        const view = file.status === 'image' ? `<img src="${esc(file.image)}" alt="${esc(file.name)}">` : `<${file.player} controls preload="metadata" src="${esc(file.url)}" aria-label="${esc(file.name)}"></${file.player}>`;
        preview.innerHTML = `${view}<span class="file-editor-preview-size">${esc(megabytes(file.size))}</span>`;
        // The browser decides by the codecs inside the file whether it can play it.
        if (file.status === 'player') preview.firstElementChild.addEventListener('error', () => { if (file.status === 'player') { file.failed = true; refresh(file.path); } });
      } else if (!image && preview.innerHTML) { preview.replaceChildren(); delete preview.dataset.version; }
      if (file?.model) {
        group.editor ??= monaco.editor.create(host, { model: null, theme: 'aiws', automaticLayout: true, minimap: { enabled: false }, scrollBeyondLastLine: false, fixedOverflowWidgets: true, fontSize: 13,
          fontFamily: getComputedStyle(document.documentElement).getPropertyValue('--font-mono').trim() || undefined });
        // Side by side, the rendered view follows the text.
        group.scrollLink ??= group.editor.onDidScrollChange(event => { if (event.scrollTopChanged && !group.divider.hidden) placeView(group.article, textPlace(group.editor)); });
        if (group.editor.getModel() !== file.model) { group.editor.updateOptions({ wordWrap: isMarkdown(file.path) ? 'on' : 'off' }); group.editor.setModel(file.model); const view = group.views.get(file.path); if (view) group.editor.restoreViewState(view); }
      } else if (group.editor?.getModel()) group.editor.setModel(null);
    }
    /** Gives the keyboard to the shown file: its text, or its rendered view when that is shown alone. */
    function focusFile(group) { if (group.host.hidden && !group.article.hidden) group.article.focus({ preventScroll: true }); else if (files.get(group.active)?.model) group.editor?.focus(); }
    /** Opens a file linked from a rendered view; a Markdown file that is not open yet keeps the view it was reached from. */
    function followLink(group, path) { if (isMarkdown(path) && !group.paths.includes(path)) group.modes.set(path, modeOf(group, files.get(group.active))); void open(path, group); }
    const textPlace = editor => scrolled(editor.getScrollTop(), editor.getScrollHeight() - editor.getLayoutInfo().height);
    const placeView = (article, place) => { article.scrollTop = place * (article.scrollHeight - article.clientHeight); };
    /** Shows the active Markdown file of a group as its text, side by side or rendered, at the place where it was being read. */
    function setMode(group, mode) {
      const file = files.get(group.active), { article, editor } = group; if (!file?.model || !isMarkdown(file.path) || mode === modeOf(group, file)) return;
      const place = group.host.hidden ? scrolled(article.scrollTop, article.scrollHeight - article.clientHeight) : textPlace(editor);
      if (mode === 'text') group.modes.delete(file.path); else group.modes.set(file.path, mode);
      drawTabs(group); showActive(group); persist();
      if (!group.host.hidden) { editor.layout(); editor.setScrollTop(place * (editor.getScrollHeight() - editor.getLayoutInfo().height)); }
      if (!article.hidden) placeView(article, place);
      focusFile(group);
    }
    /** Scrolls a strip with more lines than it shows to the shown file's tab. */
    const revealTab = group => group.tabs.querySelector('.active')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    function select(group, path, focus = false) {
      const previous = files.get(group.active);
      if (previous?.model && group.editor?.getModel() === previous.model) group.views.set(previous.path, group.editor.saveViewState());
      group.active = path; activeGroup = group.id; drawTabs(group); showActive(group); drawLayout(); revealTab(group); persist();
      const file = files.get(path);
      if (file) void revalidate(file);
      if (focus) focusFile(group);
    }
    /** Puts what was read from disk into the file: a model on first load, new text afterwards. */
    function accept(file, result) {
      if (result.unavailable) { file.model?.dispose(); Object.assign(file, { status: result.unavailable, size: result.size, limit: result.limit, model: null }); return; }
      // A picture is shown, not edited; its version lets revalidate pick up a new picture on disk.
      if (result.image) { file.model?.dispose(); Object.assign(file, { status: 'image', image: result.image, size: result.size, version: result.version, model: null }); return; }
      // A video or sound is played from its own address, in parts, so its size does not matter.
      if (result.player) { file.model?.dispose(); Object.assign(file, { status: 'player', player: result.player.split('/')[0], url: result.url, failed: false, size: result.size, version: result.version, model: null }); return; }
      file.absolutePath = result.absolutePath;
      if (file.model) file.model.setValue(result.content);
      else {
        const uri = monaco.Uri.file(result.absolutePath || file.path);
        monaco.editor.getModel(uri)?.dispose();
        file.model = monaco.editor.createModel(result.content, languageFor(monaco, file.path, result.content), uri);
        file.model.onDidChangeContent(() => {
          if (dirty(file) !== file.shownDirty) refresh(file.path);
          else for (const group of holders(file.path)) if (group.active === file.path && modeOf(group, file) !== 'text') showActive(group);
        });
      }
      Object.assign(file, { status: 'ready', version: result.version, savedId: file.model.getAlternativeVersionId() });
    }
    async function load(file) {
      try {
        const result = await read(file.path);
        if (!result.image && !result.player) monaco ??= await loadMonaco();
        if (files.get(file.path) !== file) return;
        accept(file, result); file.restored = false;
      } catch (problem) {
        if (files.get(file.path) !== file) return;
        if (file.model) { error(problem.message); return; }
        // A file left open on the last visit that is gone now is dropped without a word.
        if (file.restored) { for (const group of holders(file.path)) detach(group, file.path); forget(file); return; }
        Object.assign(file, { status: 'error', message: problem.message });
      }
      refresh(file.path);
    }
    /** A file without unsaved changes follows the disk: it is read again when it is shown. */
    async function revalidate(file) {
      if (!['ready', 'image', 'player'].includes(file.status) || file.saving || file.checking || dirty(file)) return;
      file.checking = true;
      try {
        const result = await read(file.path);
        if (files.get(file.path) === file && !dirty(file) && !file.saving && (result.version !== file.version || file.failed)) { accept(file, result); refresh(file.path); }
      } catch { /* A file that is gone or unreadable keeps its text; saving reports the problem. */ }
      finally { file.checking = false; }
    }
    /** Opens a project-relative file path as a tab of a group (the focused one by default); a tab already there is only selected. */
    async function open(path, group = focusedGroup()) {
      if (!group.paths.includes(path)) group.paths.push(path);
      if (files.has(path)) { select(group, path, true); return; }
      const file = { path, name: path.split('/').pop(), status: 'loading', model: null };
      files.set(path, file); select(group, path);
      await load(file);
      if (group.active === path) focusFile(group);
    }
    /** Saves a file; resolves whether its text is on disk afterwards. */
    async function save(path = focusedGroup().active, overwrite = false) {
      const file = files.get(path);
      if (!file?.model || file.saving) return false;
      if (!dirty(file) && !overwrite) return true;
      const savedId = file.model.getAlternativeVersionId();
      file.saving = true; refresh(path);
      try {
        const result = await api(`${url}/content`, 'PUT', { path, content: file.model.getValue(), ...(overwrite ? { overwrite: true } : { version: file.version }) });
        Object.assign(file, { version: result.version, savedId });
        toast(t('Dosya kaydedildi'));
        return true;
      } catch (problem) {
        if (problem.status !== 409) { error(problem.message); return false; }
        file.saving = false;
        const answer = await confirm(t('Dosya diskte değişti'), `${file.name}: ${t('Bu dosya sen düzenlerken başka bir süreç tarafından değiştirildi. Üzerine yazarsan o değişiklikler kaybolur.')}`, { confirmLabel: t('Üzerine yaz'), danger: true, alternativeLabel: t('Diskteki sürümü yükle') });
        if (files.get(path) !== file) return false;
        if (answer === true) return save(path, true);
        if (answer === 'alternative') await load(file);
        return false;
      } finally { file.saving = false; if (files.get(path) === file) refresh(path); }
    }
    /** Closes a file for good once no group shows it. */
    function forget(file) {
      if (files.get(file.path) !== file || holders(file.path).length) return;
      files.delete(file.path); file.model?.dispose(); persist(); changed();
    }
    /** Takes a tab out of a group: the next tab takes its place, and a group left empty closes unless it is the last one. */
    function detach(group, path) {
      const order = ordered(group).map(file => file.path), index = order.indexOf(path), file = files.get(path);
      group.paths = group.paths.filter(item => item !== path); group.views.delete(path); group.modes.delete(path); group.markdown.forget(path);
      if (file?.model && group.editor?.getModel() === file.model) group.editor.setModel(null);
      if (!group.paths.length && groups.size > 1) {
        layout = splitLayout.remove(layout, group.id); groups.delete(group.id); group.editor?.dispose(); group.element.remove();
        if (activeGroup === group.id) activeGroup = groupOrder()[0].id;
        drawLayout(); persist();
      } else if (group.active === path) select(group, order[index + 1] ?? order[index - 1] ?? '', group.tabs.contains(document.activeElement) || group.element.contains(document.activeElement));
      else { drawTabs(group); persist(); }
    }
    /** Closes a tab; the last tab of a file with unsaved changes saves or discards them only after asking. */
    async function close(path, group = holders(path)[0]) {
      const file = files.get(path);
      if (!file || !group?.paths.includes(path)) return;
      if (dirty(file) && holders(path).length === 1) {
        select(group, path);
        const answer = await confirm(t('Değişiklikler kaydedilmedi'), `${file.name}: ${t('Bu dosyadaki değişiklikler kaydedilsin mi?')}`, { confirmLabel: t('Kaydet'), alternativeLabel: t('Kaydetme') });
        if (answer === false || files.get(path) !== file || answer === true && !await save(path)) return false;
      }
      if (files.get(path) !== file || !group.paths.includes(path)) return false;
      detach(group, path); forget(file);
      return true;
    }
    /** Closes several tabs of a group one after another; a cancelled unsaved-changes question stops the rest. */
    async function closeAll(group, paths) { for (const path of paths) if (group.paths.includes(path) && await close(path, group) === false) return; }
    /**
     * Shows a tab of source in a new group on a side (left, right, top, bottom) of target. move takes it out of source, as a
     * dragged tab does; otherwise the file stays open in both, as Split does.
     */
    function split(source, path, side, { move = false, target = source } = {}) {
      const group = createGroup(); group.paths = [path]; if (source.modes.has(path)) group.modes.set(path, source.modes.get(path));
      layout = splitLayout.insert(layout, group.id, target.id, side);
      if (move) detach(source, path);
      select(group, path, true); revealTab(target);
    }
    /** Moves a tab of source into target, after target's own tabs. */
    function moveTab(source, path, target) {
      if (!target.paths.includes(path)) { target.paths.push(path); if (source.modes.has(path)) target.modes.set(path, source.modes.get(path)); }
      detach(source, path); select(target, path, true);
    }
    /** Where a dragged tab lands: a group's tab strip or middle takes it in, a side of a group splits it there. */
    function tabDrop(source, path, x, y) {
      const hit = document.elementFromPoint(x, y), group = element.contains(hit) ? groupOf(hit) : null; if (!group) return null;
      const box = group.body.getBoundingClientRect();
      if (!group.body.contains(hit)) return group === source ? null : { group, side: 'center', rect: box };
      const drop = splitLayout.paneDrop(box, x, y);
      // A tab dropped on its own group goes nowhere, and the only tab of a group cannot split away from it.
      if (group === source && (drop.side === 'center' || source.paths.length === 1)) return null;
      return { ...drop, group };
    }
    async function copy(value) { toast(value && await copyText(value) ? t('Yol kopyalandı') : t('Kopyalanamadı')); }
    function launch(path, action) { void api(`${url}/open`, 'POST', { path, action }).catch(problem => error(problem.message)); }
    function setPinned(path, pinned) { const file = files.get(path); if (file) { file.pinned = pinned; for (const group of holders(path)) drawTabs(group); persist(); } }
    /** The tab's context menu, like VS Code's: closing tabs, copying its path, revealing, pinning and splitting it. Pinned tabs stay open on bulk closes. */
    function openTabMenu(group, path, x, y, restore) {
      const file = files.get(path); if (!file) return;
      const order = ordered(group), index = order.indexOf(file), loose = entry => entry !== file && !entry.pinned;
      const others = order.filter(loose).map(entry => entry.path), right = order.slice(index + 1).filter(loose).map(entry => entry.path);
      const saved = order.filter(entry => !entry.pinned && !dirty(entry)).map(entry => entry.path), all = order.filter(entry => !entry.pinned).map(entry => entry.path);
      showMenu(x, y, [
        { label: t('Kapat'), run: () => close(path, group) },
        { label: t('Diğerlerini kapat'), disabled: !others.length, run: () => closeAll(group, others) },
        { label: t('Sağdakileri kapat'), disabled: !right.length, run: () => closeAll(group, right) },
        { label: t('Kaydedilenleri kapat'), disabled: !saved.length, run: () => closeAll(group, saved) },
        { label: t('Tümünü kapat'), disabled: !all.length, run: () => closeAll(group, all) },
        '-',
        { label: t('Yolu kopyala'), run: async () => copy(file.absolutePath || (await read(path).catch(() => ({}))).absolutePath) },
        { label: t('Göreli yolu kopyala'), run: () => copy(path) },
        '-',
        { label: revealLabel(), run: () => launch(path, 'reveal') },
        ...(onReveal ? [{ label: t('Gezgin görünümünde göster'), run: () => onReveal(path) }] : []),
        '-',
        file.pinned ? { label: t('Sabitlemeyi kaldır'), run: () => setPinned(path, false) } : { label: t('Sabitle'), run: () => setPinned(path, true) },
        '-',
        { label: t('Sağa böl'), run: () => split(group, path, 'right') },
        { label: t('Aşağı böl'), run: () => split(group, path, 'bottom') },
      ], restore);
    }

    element.addEventListener('click', event => {
      const group = groupOf(event.target); if (!group) return;
      const closing = event.target.closest('[data-editor-close]'), unpin = event.target.closest('[data-editor-unpin]'), tab = event.target.closest('[data-editor-file]');
      if (closing) void close(closing.dataset.editorClose, group); else if (unpin) setPinned(unpin.dataset.editorUnpin, false); else if (tab) select(group, tab.dataset.editorFile, true);
      else if (event.target.closest('[data-editor-mode]')) setMode(group, event.target.closest('[data-editor-mode]').dataset.editorMode);
      else if (event.target.closest('[data-editor-save]')) void save(group.active);
      else if (event.target.closest('[data-editor-launch]') && files.has(group.active)) launch(group.active, 'open');
    });
    element.addEventListener('contextmenu', event => {
      const group = groupOf(event.target), tab = event.target.closest('.file-editor-tab')?.querySelector('[data-editor-file]'); if (!group || !tab) return;
      event.preventDefault(); openTabMenu(group, tab.dataset.editorFile, event.clientX, event.clientY, tab);
    });
    element.addEventListener('auxclick', event => { const group = groupOf(event.target), tab = event.button === 1 && event.target.closest('.file-editor-tab')?.querySelector('[data-editor-file]'); if (group && tab) { event.preventDefault(); void close(tab.dataset.editorFile, group); } });
    // Dividers between groups resize them; a tab dragged by its title moves to another group or splits one.
    element.addEventListener('pointerdown', event => {
      if (event.target.closest('.split-resizer')) { splitLayout.startResize(event, dividedBy(event.target), persist, { row: 240, column: 120 }); return; }
      const group = groupOf(event.target), tab = event.target.closest('.file-editor-tab');
      if (group) focusGroup(group);
      if (!group || !tab || event.target.closest('.icon-button')) return;
      const path = tab.querySelector('[data-editor-file]').dataset.editorFile;
      splitLayout.startDrag(event, {
        target: (x, y) => tabDrop(group, path, x, y),
        onStart: () => tab.classList.add('drag-source'), onFinish: () => tab.classList.remove('drag-source'),
        onDrop: drop => { if (!groups.has(group.id) || !group.paths.includes(path)) return; if (drop.side === 'center') moveTab(group, path, drop.group); else split(group, path, drop.side, { move: true, target: drop.group }); },
      });
    });
    element.addEventListener('focusin', event => { const group = groupOf(event.target); if (group) focusGroup(group); });
    element.addEventListener('keydown', event => {
      if (splitLayout.keyResize(event, dividedBy(event.target), persist)) return;
      const group = groupOf(event.target); if (!group) return;
      const tab = event.target.closest('[data-editor-file]');
      if (tab && (event.key === 'ContextMenu' || event.key === 'F10' && event.shiftKey)) {
        event.preventDefault(); const box = tab.getBoundingClientRect(); openTabMenu(group, tab.dataset.editorFile, box.left + 12, box.bottom, tab); return;
      }
      if (tab) { const next = tabStep(event, ordered(group).map(file => file.path), group.active); if (next) { select(group, next); group.tabs.querySelector('[aria-selected=true]')?.focus(); return; } }
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      // Ctrl+Shift+V (⌘⇧V) switches a Markdown file between its rendered view and its text, as in VS Code.
      if (event.shiftKey) { if (event.key.toLowerCase() === 'v' && isMarkdown(group.active)) { event.preventDefault(); event.stopPropagation(); setMode(group, modeOf(group, files.get(group.active)) === 'preview' ? 'text' : 'preview'); } return; }
      // Ctrl+S (⌘S) saves and Ctrl+\ (⌘\) splits the file to the right, as in VS Code; Monaco leaves both keys alone.
      if (event.key.toLowerCase() === 's') { event.preventDefault(); event.stopPropagation(); void save(group.active); }
      else if (event.key === '\\' && files.has(group.active)) { event.preventDefault(); event.stopPropagation(); split(group, group.active, 'right'); }
    });

    // The files left open on the last visit come back in their groups.
    const restored = savedLayout(projectId);
    if (restored) {
      layout = restored.layout; groupCount = Math.max(0, ...restored.groups.map(item => Number(/^g(\d+)$/.exec(item.id)?.[1]) || 0));
      for (const item of restored.groups) {
        const group = createGroup(item.id); group.paths = item.paths; group.active = item.active; group.modes = new Map(item.modes);
        for (const path of item.paths) if (!files.has(path)) files.set(path, { path, name: path.split('/').pop(), status: 'loading', model: null, restored: true, pinned: restored.pinned.includes(path) });
      }
      activeGroup = restored.active;
      for (const group of groupOrder()) { drawTabs(group); showActive(group); }
      drawLayout();
      for (const file of [...files.values()]) void load(file);
    } else { layout = { id: createGroup().id }; activeGroup = layout.id; drawTabs(groups.get(activeGroup)); drawLayout(); }

    /** Called when the editor comes back on screen: the files it shows are checked against the disk. */
    function show() { for (const group of groupOrder()) { const file = files.get(group.active); if (file) void revalidate(file); } }
    function destroy() {
      lines?.disconnect();
      for (const group of groups.values()) group.editor?.dispose();
      for (const file of files.values()) file.model?.dispose();
      // Pending reads check the file identity before installing a model.
      groups.clear(); files.clear(); element.remove();
    }
    return { element, projectId, open, show, save, close, destroy, shownFile, hasFiles: () => files.size > 0, hasUnsaved };
  }
  Object.assign(window.AIWSFiles, { createEditor, hasSavedEditor });
})();
