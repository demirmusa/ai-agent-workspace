(function () {
  'use strict';
  // Each visible console owns a view of the same backend PTY. Never move a live
  // xterm textarea between consoles: removing it from the DOM drops its focus.
  //
  // Output is a single character stream per run. Live chunks carry their offset
  // in that stream, so a view can join at any time: it loads the replay (which
  // ends at a known offset) and then applies only the live data after it.
  const views = new Set();
  // Serialize changes to this connection. A mount waits for its subscription
  // before reading the replay so output cannot fall between the two requests.
  let subscriptionFeed;
  function subscribe(send) {
    subscriptionFeed = send && { send, last: null, tail: Promise.resolve() };
    if (subscriptionFeed) syncFeed();
    // A reconnect can miss the final output even if no later chunk reports a gap.
    if (send !== null) for (const view of views) if (view.interactive()) view.reload();
  }
  function syncFeed() {
    const current = subscriptionFeed;
    if (!current) return;
    if (!current.pending) {
      current.pending = current.tail = current.tail.then(() => {
        current.pending = null;
        if (current !== subscriptionFeed) return;
        const ids = [...new Set(Array.from(views, view => view.runId))].sort();
        if (current.last && ids.length === current.last.length && ids.every((id, i) => id === current.last[i])) return;
        current.last = ids;
        return current.send(ids);
      });
    }
    return current.pending;
  }
  // Several views can show one PTY, but only one may decide its size. The view
  // the user touched last (or the newest visible one) owns the dimensions.
  const sizeOwners = new Map();
  // The server accepts at most 65536 characters of input per request.
  const INPUT_BATCH = 32768;
  // One input request: how long it waits for an answer, and how often it is tried before the keys are given up.
  const INPUT_TIMEOUT_MS = 10000, INPUT_ATTEMPTS = 3, INPUT_RETRY_MS = 300;
  // Output held for a hidden terminal; beyond this the terminal reloads its replay when it is shown again.
  const HELD_LIMIT = 4_000_000;
  // xterm parses everything it has been given in slices of up to 12 ms, and no other terminal's key or echo is handled
  // meanwhile. A flood (a large `cat`) is therefore handed over in pieces of this size, one per task, which parse in
  // a few milliseconds each; smaller output goes straight in. See "Terminal input latency" in wiki/Development.md.
  const WRITE_PIECE = 32768;
  // A console answers the queries in output it parses within this time of the output arriving (see parse). Programs wait
  // a second or two for an answer (crossterm's cursor position: 2 s), and a later answer is read as typed text; Chrome
  // and Electron delay a background page's timers by up to a second, and such a page may be the terminal's only console.
  const ANSWER_WITHIN_MS = 1500;
  // The next task, without the 4 ms that nested timers wait.
  const nextTask = (() => {
    const Channel = window.MessageChannel || globalThis.MessageChannel;
    if (!Channel) return task => setTimeout(task, 0);
    const channel = new Channel(), tasks = [];
    channel.port1.onmessage = () => tasks.shift()?.();
    return task => { tasks.push(task); channel.port2.postMessage(null); };
  })();
  function receive(runId, offset, data) {
    for (const view of views) if (view.runId === runId) view.receive(offset, data);
  }
  // Input latency, a debug measurement that is off by default. While it records, every key that types into a terminal
  // is timed from its keydown to the moment xterm has written the first live output that follows it (the echo, in a
  // shell) and to the start of the next frame. `AIWSTerminal.latency.start()` begins, `stop()` ends and returns the
  // samples with p50, p95 and max per run. See "Terminal input latency" in wiki/Development.md.
  const latency = (() => {
    let runs = null;
    const percentile = (sorted, q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
    const stats = values => {
      const sorted = [...values].sort((a, b) => a - b), round = value => Math.round(value * 10) / 10;
      return sorted.length ? { n: sorted.length, p50: round(percentile(sorted, 0.5)), p95: round(percentile(sorted, 0.95)), max: round(sorted.at(-1)) } : { n: 0 };
    };
    const add = (runId, field, value) => {
      if (!runs) return;
      if (!runs.has(runId)) runs.set(runId, { written: [], frame: [] });
      runs.get(runId)[field].push(value);
    };
    return {
      get recording() { return runs !== null; },
      start() { runs = new Map(); },
      stop() {
        const result = {};
        for (const [runId, samples] of runs || []) result[runId] = { written: stats(samples.written), frame: stats(samples.frame), samples };
        runs = null;
        return result;
      },
      /** The write callback that answers the keys typed since the last live output; `keys` are keydown time stamps. */
      answer(runId, keys) {
        return () => {
          const written = performance.now();
          for (const key of keys) add(runId, 'written', written - key);
          requestAnimationFrame(frame => { for (const key of keys) add(runId, 'frame', frame - key); });
        };
      },
    };
  })();
  // GPU rendering. xterm's WebGL renderer draws a busy TUI (spinners, status lines, diffs) far cheaper than its DOM
  // renderer, but a page gets only about 16 live WebGL contexts. This is their one owner: only shown terminals hold a
  // context, at most GPU_LIMIT at a time, a hidden or destroyed terminal gives its context back at once, and every other
  // terminal draws with the DOM renderer. A terminal whose WebGL renderer could not start or lost its context stays on
  // the DOM renderer for good, so a failing GPU is never retried in a loop. The two renderers measure the cells a little
  // differently, so a terminal is fitted again whenever its renderer changes (else its last column could end under the scrollbar).
  const GPU_LIMIT = 12;
  const gpu = (() => {
    const members = new Map(), holding = new Set();
    let enabled = true;
    const wanted = member => enabled && !member.failed && member.shown();
    const release = member => {
      const { addon, canvases } = member;
      if (!addon) return;
      member.addon = null; member.canvases = []; holding.delete(member);
      try { addon.dispose(); } catch { /* The terminal goes on with the DOM renderer. */ }
      member.view.resize();
      // A disposed renderer leaves its context to the garbage collector, and until then the context still counts
      // against the page's limit; losing it now frees the slot. The addon's 2D layer canvases answer null here.
      for (const canvas of canvases) canvas.getContext?.('webgl2')?.getExtension?.('WEBGL_lose_context')?.loseContext?.();
    };
    const attach = member => {
      const Addon = window.WebglAddon?.WebglAddon;
      if (!Addon) return;
      const before = new Set(member.element.querySelectorAll('canvas'));
      let addon = null;
      try { addon = new Addon(); member.terminal.loadAddon(addon); }
      catch {
        // No WebGL2 (or the renderer failed to start): the DOM renderer keeps drawing, silently.
        member.failed = true;
        try { addon?.dispose(); } catch { /* Nothing was attached. */ }
        return;
      }
      member.addon = addon; holding.add(member);
      member.canvases = [...member.element.querySelectorAll('canvas')].filter(canvas => !before.has(canvas));
      member.view.resize();
      addon.onContextLoss?.(() => { member.failed = true; release(member); fill(); });
    };
    // Shown terminals waiting for a context get the free ones, oldest terminal first.
    const fill = () => {
      for (const member of members.values()) {
        if (holding.size >= GPU_LIMIT) return;
        if (!member.addon && wanted(member)) attach(member);
      }
    };
    const sync = member => {
      if (!wanted(member)) { if (member.addon) { release(member); fill(); } return; }
      if (!member.addon && holding.size < GPU_LIMIT) attach(member);
    };
    const refresh = member => { try { member?.addon?.clearTextureAtlas?.(); } catch { /* The next frame redraws anyway. */ } };
    return {
      /** Registers a terminal view; `shown()` tells whether it is on screen now. */
      add(view, terminal, element, shown) { const member = { view, terminal, element, shown, addon: null, canvases: [], failed: false }; members.set(view, member); sync(member); },
      remove(view) { const member = members.get(view); if (!member) return; members.delete(view); if (member.addon) { release(member); fill(); } },
      /** Re-evaluates a view after it was shown or hidden. */
      sync(view) { const member = members.get(view); if (member) sync(member); },
      /** Redraws the glyph atlas of one view (theme change) or of every view (zoom, fonts). */
      refresh(view) { if (view) refresh(members.get(view)); else for (const member of holding) refresh(member); },
      /** The terminal GPU setting: off releases every context, on gives them to shown terminals again. */
      setEnabled(value) {
        enabled = value !== false;
        if (!enabled) for (const member of [...holding]) release(member);
        else fill();
      },
      /** How many terminals draw with WebGL now. */
      active: () => holding.size,
    };
  })();
  // A zoom changes the device pixel ratio and a font that finishes loading changes the glyphs: redraw the GPU atlases.
  const watchPixelRatio = () => window.matchMedia?.(`(resolution: ${window.devicePixelRatio || 1}dppx)`)?.addEventListener?.('change', () => { gpu.refresh(); watchPixelRatio(); }, { once: true });
  watchPixelRatio();
  window.document?.fonts?.addEventListener?.('loadingdone', () => gpu.refresh());
  const ANSI_COLORS = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];
  // Plain http(s) URLs in terminal output, including ones wrapped across multiple rows.
  const TERMINAL_URL_RE = /\bhttps?:\/\/[^\s<>"'`\u0000-\u001f]+/gi;
  const URL_BRACKET_PAIRS = { ')': '(', ']': '[', '}': '{' };
  function trimTerminalUrl(raw) {
    let url = raw;
    while (url.length) {
      const last = url[url.length - 1];
      if ('.,;:!?\'"<>'.includes(last)) { url = url.slice(0, -1); continue; }
      const opener = URL_BRACKET_PAIRS[last];
      if (opener && url.split(opener).length < url.split(last).length) { url = url.slice(0, -1); continue; }
      break;
    }
    return url;
  }
  function terminalLineLinks(buffer, lineNumber, activate) {
    const rowIndex = lineNumber - 1;
    if (!buffer || !buffer.getLine?.(rowIndex)) return undefined;
    let startRow = rowIndex, endRow = rowIndex;
    while (startRow > 0 && buffer.getLine(startRow)?.isWrapped) startRow--;
    while (endRow + 1 < buffer.length && buffer.getLine(endRow + 1)?.isWrapped) endRow++;
    let text = '';
    const coords = [];
    for (let row = startRow; row <= endRow; row++) {
      const line = buffer.getLine(row);
      if (!line) continue;
      if (typeof line.getCell === 'function') {
        const limit = row === endRow ? (line.getTrimmedLength?.() ?? line.length) : line.length;
        for (let col = 0; col < limit; col++) {
          const cell = line.getCell(col);
          if (!cell) continue;
          const width = cell.getWidth();
          if (width === 0) continue;
          const chars = cell.getChars() || ' ';
          for (let i = 0; i < chars.length; i++) { text += chars[i]; coords.push({ x: col + 1, y: row + 1, endX: col + width }); }
        }
      } else {
        const chars = line.translateToString(row === endRow);
        for (let i = 0; i < chars.length; i++) { text += chars[i]; coords.push({ x: i + 1, y: row + 1, endX: i + 1 }); }
      }
    }
    const links = [];
    TERMINAL_URL_RE.lastIndex = 0;
    for (let match; (match = TERMINAL_URL_RE.exec(text));) {
      const trimmed = trimTerminalUrl(match[0]);
      const href = trimmed && window.AIWSUI?.safeHttpUrl?.(trimmed);
      if (!href) continue;
      const start = coords[match.index], end = coords[match.index + trimmed.length - 1];
      if (!start || !end || start.y > lineNumber || end.y < lineNumber) continue;
      links.push({ range: { start: { x: start.x, y: start.y }, end: { x: end.endX, y: end.y } }, text: href, activate });
    }
    return links.length ? links : undefined;
  }
  // The xterm options that follow the terminal tokens of the application theme (styles.css).
  function themeOptions(host) {
    const style = window.getComputedStyle?.(host);
    const color = name => style?.getPropertyValue(`--terminal${name}`)?.trim() || undefined;
    const theme = { background: color(''), foreground: color('-ink'), cursor: color('-cursor'), selectionBackground: color('-selection'),
      scrollbarSliderBackground: color('-scrollbar'), scrollbarSliderHoverBackground: color('-scrollbar-hover'), scrollbarSliderActiveBackground: color('-scrollbar-active') };
    for (const name of ANSI_COLORS) {
      theme[name] = color(`-ansi-${name}`);
      theme[`bright${name[0].toUpperCase()}${name.slice(1)}`] = color(`-ansi-bright-${name}`);
    }
    return { theme, minimumContrastRatio: Number(color('-min-contrast')) || 1 };
  }
  function create(host, { run, output = '', end, load, onInput, onResize, onClear, onImage, onError = () => {} }) {
    const element = host.ownerDocument.createElement('div');
    element.className = 'terminal-instance';
    host.append(element);
    let current = run, replay = '', revision = 0, destroyed = false, frame = null, fitTimer = null, resizeTimer = null;
    let position = 0, replaying = false, replayId = 0, loading = null, queued = [], lastSize = '', sentSize = '', recorded = null;
    let queuedSize = 0, missedUntil = 0;
    function takeQueue() {
      const pending = queued;
      queued = []; queuedSize = 0;
      return pending;
    }
    let inputQueue = Promise.resolve(), outgoing = [], sending = false, lastSent = '';
    // Input latency (see `latency`): the last keydown, and the keys sent since the last live output.
    let keyDown = null, keys = [];
    // A terminal is shown while no ancestor is [hidden] (no layout read) and the resize observer last saw it with a size.
    // The GPU also waits for the first size report (measured): a console created in a hidden place must not take a context.
    let sized = true, measured = !window.ResizeObserver, held = [], heldSize = 0, heldReload = false;
    const shown = () => sized && !host.closest('[hidden]');
    const listeners = new Set(), subscriptions = [];
    let terminal = null, fit = null, themeObserver, fallbackResizes, fallbackTrimmed = false;
    // Theme switches and plugin themes repaint the terminal without touching its contents; the GPU renderer also redraws
    // the glyphs it cached in the old colors. A view off the page (a hidden tab, a minimized pane) has no theme tokens to
    // read, so it takes the new colors when it is shown again.
    let themeStale = false;
    const applyTheme = () => { themeStale = !host.isConnected; if (themeStale) return; Object.assign(terminal.options, themeOptions(host)); gpu.refresh(api); };
    const interactive = () => current.terminalMode === 'pty' && ['running', 'waiting'].includes(current.status);
    const visible = () => !destroyed && sized && element.isConnected && !element.closest('[hidden]');
    const viewport = () => {
      const buffer = terminal?.buffer?.active;
      return { atBottom: !buffer || buffer.viewportY >= buffer.baseY, revision };
    };
    // xterm draws its own scrollbar and shows it only while the pointer is over the terminal or it scrolls; terminals.css
    // keeps it shown while the active buffer has scrollback (with none, its slider would fill the whole track).
    const markScrollback = () => element.classList.toggle('terminal-scrollback', (terminal?.buffer?.active?.baseY || 0) > 0);
    const publish = () => { markScrollback(); for (const listener of listeners) listener(viewport()); };
    // Tell the PTY the final size only after the layout settles: every resize makes
    // a TUI repaint the whole screen, and racing repaints garble the output.
    const sendSize = () => {
      resizeTimer = null;
      if (!visible() || !interactive() || !lastSize) return;
      // Another window showing the same PTY must not resize it while the user works elsewhere.
      if (!host.ownerDocument.hasFocus()) return;
      const owner = sizeOwners.get(current.id);
      if (owner && owner !== api && owner.visible()) return;
      if (owner !== api) { sizeOwners.set(current.id, api); sentSize = ''; }
      if (lastSize === sentSize) return;
      sentSize = lastSize;
      const [cols, rows] = lastSize.split('x').map(Number);
      Promise.resolve(onResize?.({ cols, rows })).catch(() => { if (sentSize === `${cols}x${rows}`) sentSize = ''; });
    };
    const scheduleSize = (delay = 150) => { clearTimeout(resizeTimer); resizeTimer = setTimeout(sendSize, delay); };
    const resize = () => {
      if (themeStale) applyTheme();
      if (shown()) flushHeld();
      if (!visible() || replaying) return;
      // A finished run's output was drawn for the PTY's own size; refitting it to the panel garbles the TUI.
      if (recorded && !interactive()) { try { if (terminal.cols !== recorded.cols || terminal.rows !== recorded.rows) terminal.resize(recorded.cols, recorded.rows); } catch { /* Resize again once the console has a layout. */ } return; }
      try { fit?.fit(); } catch { /* Fit again once the console has a layout. */ }
      if (terminal?.cols && terminal?.rows) lastSize = `${terminal.cols}x${terminal.rows}`;
      if (interactive() && lastSize && lastSize !== sentSize) scheduleSize();
    };
    // Fitting reflows the whole scrollback; while a panel is dragged, fit at most
    // every few frames and once more when the size settles.
    const scheduleResize = () => {
      if (frame !== null || destroyed) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        if (fitTimer === null) { resize(); fitTimer = setTimeout(() => { fitTimer = null; resize(); }, 90); }
      });
    };
    const claimSize = () => {
      if (!interactive()) return;
      if (sizeOwners.get(current.id) !== api) { sizeOwners.set(current.id, api); sentSize = ''; }
      if (lastSize && lastSize !== sentSize) scheduleSize(0);
    };
    // A request that gets no answer (a dropped or stalled connection) is sent again under the same id, which the service
    // writes once (terminal-input.ts). An answered error is final.
    const deliver = async (data, reply) => {
      const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
      for (let attempt = 1; ; attempt++) {
        try { return await onInput(data, reply, { id, signal: AbortSignal.timeout(INPUT_TIMEOUT_MS) }); }
        catch (error) { if (error?.status || attempt >= INPUT_ATTEMPTS || destroyed) throw error; }
        await new Promise(resolve => setTimeout(resolve, INPUT_RETRY_MS));
      }
    };
    // HTTP requests can complete out of order. Keep keystrokes and escape
    // sequences in the order in which they were produced. Keys typed while a
    // request is in flight go out together in the next one instead of one round trip each.
    // `reply` marks xterm's answers to the output that ended at that offset (see parse); they go in requests of their own.
    const send = (data, reply) => {
      if (!interactive() || destroyed) return;
      if (reply === undefined) { if (sizeOwners.get(current.id) !== api) claimSize(); lastSent = data; }
      const last = outgoing.at(-1);
      if (last && reply === undefined && last.reply === undefined) last.data += data;
      // A terminal answers a query in a few dozen characters; output asking thousands at once loses the rest of the answers.
      else outgoing.push({ data: reply === undefined ? data : data.slice(0, INPUT_BATCH), reply });
      if (sending) return;
      sending = true;
      inputQueue = inputQueue.then(async () => {
        while (outgoing.length && !destroyed && interactive()) {
          const item = outgoing[0], next = item.data.slice(0, INPUT_BATCH);
          item.data = item.data.slice(next.length);
          if (!item.data) outgoing.shift();
          await deliver(next, item.reply);
        }
      }).catch(error => onError(error)).finally(() => { outgoing = []; sending = false; });
    };
    // xterm answers the queries in the output it parses (device attributes `ESC[c`, cursor position `ESC[6n`, modes
    // `ESC[?2004$p`, colors `ESC]11;?`...) through onData, in the same call that parses the output and then runs the
    // write's callback; typed input comes from a DOM event, with no write callback after it. So what onData gives waits
    // for the end of the call: a write's callback settles what its output answered, and whatever no callback settled is
    // the user's input, which goes out when the call ends, or before the next output is written.
    // Only output parsed as it arrives is answered, marked with the offset where that output ended: the service passes
    // the first answer for it to the PTY and drops the same answer from the program's other consoles (terminal-input.ts).
    // Output parsed later than ANSWER_WITHIN_MS after it arrived (live output held while the console was hidden, a page in
    // the background whose timers the browser slowed down, a long flood) and a replay asked long ago, by a program that
    // may be gone or has stopped waiting, and the program would read the answer as typed text: `[?1;2c`, `]11;rgb:…`. A
    // page in the background that still parses in time answers: it may be the only console of the terminal.
    let unsettled = '';
    const settle = reply => { const data = unsettled; unsettled = ''; if (data && reply !== null) send(data, reply); };
    const fromXterm = data => {
      if (keyDown !== null) { if (latency.recording) keys.push(keyDown); keyDown = null; }
      if (!unsettled) queueMicrotask(() => settle());
      unsettled += data;
    };
    // `reply` is the offset where live output ends, or null for output whose queries must stay unanswered; `arrived` is
    // when the live output arrived.
    const parse = (data, reply, done, arrived) => { settle(); terminal.write(data, () => { settle(reply !== null && performance.now() - arrived <= ANSWER_WITHIN_MS ? reply : null); done?.(); }); };
    const focus = event => { if (event.button === 0 && interactive()) { claimSize(); terminal?.focus(); } };
    host.addEventListener('pointerdown', focus);
    // A pasted image is not typed into the PTY: it is uploaded and its local path is typed instead,
    // with a thumbnail strip that opens the image full size.
    let removePreview = null;
    const pasteImage = event => {
      const files = [...(event.clipboardData?.items || [])].filter(item => item.kind === 'file' && item.type.startsWith('image/')).map(item => item.getAsFile()).filter(Boolean);
      if (!files.length || !onImage || !interactive()) return;
      // Copied text (for example from an office document) still pastes as usual.
      if (event.clipboardData?.getData?.('text/plain')) return;
      event.preventDefault(); event.stopImmediatePropagation();
      removePreview?.(); removePreview = window.AIWSImages?.pastePreview?.(element, files) || null;
      inputQueue = inputQueue.then(async () => {
        for (const file of files) {
          const path = await onImage(file);
          if (!destroyed && interactive()) await deliver('"' + path.replace(/[\r\n\x00-\x1f\x7f]/g, '') + '" ');
        }
      }).catch(onError);
    };
    host.addEventListener('paste', pasteImage, true);
    // A file dragged from the files panel types its absolute path at the cursor, quoted when needed.
    const draggedFile = event => interactive() && event.dataTransfer?.types?.includes?.(window.AIWSFiles?.absolutePathType);
    const dragOver = event => {
      if (!draggedFile(event)) return;
      event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = 'copy';
      element.classList.add('path-drop-target');
    };
    const dragLeave = event => { if (!element.contains(event.relatedTarget)) element.classList.remove('path-drop-target'); };
    const dropPath = event => {
      element.classList.remove('path-drop-target');
      if (!draggedFile(event)) return;
      event.preventDefault(); event.stopPropagation();
      const path = event.dataTransfer.getData(window.AIWSFiles.absolutePathType).replace(/[\r\n\x00-\x1f\x7f]/g, '');
      if (!path) return;
      claimSize(); terminal?.focus();
      const text = (/[\s"'`$&|;<>()[\]{}^%!,]/.test(path) ? `"${path}"` : path) + ' ';
      inputQueue = inputQueue.then(() => { if (!destroyed && interactive()) return deliver(text); }).catch(onError);
    };
    host.addEventListener('dragover', dragOver, true); host.addEventListener('dragleave', dragLeave, true); host.addEventListener('drop', dropPath, true);
    const openTerminal = () => {
      if (destroyed || !window.Terminal) return;
      element.replaceChildren();
      // Opens OSC 8 hyperlinks and plain http(s) URLs directly with target _blank so browsers open a new tab and
      // Electron's setWindowOpenHandler hands the URL to the system browser (xterm's default calls window.open() with
      // no URL, which Electron denies before location.href can be set).
      const activateLink = (event, text) => {
        if (event?.button && event.button !== 0) return;
        if (terminal?.hasSelection?.()) return;
        const href = window.AIWSUI?.safeHttpUrl?.(text);
        if (href) window.open(href, '_blank', 'noopener,noreferrer');
      };
      terminal = new window.Terminal({
        cursorBlink: true, convertEol: run.terminalMode !== 'pty',
        fontFamily: 'Cascadia Code, Cascadia Mono, Consolas, monospace', fontSize: 12, scrollback: 5000,
        linkHandler: { activate: activateLink },
        ...themeOptions(host),
      });
      themeObserver = window.MutationObserver ? new window.MutationObserver(applyTheme) : null;
      themeObserver?.observe(host.ownerDocument.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-plugin-theme'] });
      fit = window.FitAddon?.FitAddon ? new window.FitAddon.FitAddon() : null;
      if (fit) terminal.loadAddon(fit);
      terminal.open(element);
      // Let the browser dispatch copy and paste to xterm's clipboard handlers.
      // With no selection Ctrl+C still reaches the PTY as an interrupt; Ctrl+V
      // would otherwise be sent as a literal ^V and the paste event never fires.
      terminal.attachCustomKeyEventHandler?.(event => {
        if (event.type === 'keydown' && latency.recording) keyDown = event.timeStamp;
        if (!(event.ctrlKey || event.metaKey) || event.altKey) return true;
        const key = event.key.toLowerCase();
        if (key === 'v') return false;
        return !(key === 'c' && terminal.hasSelection?.());
      });
      subscriptions.push(terminal.registerLinkProvider?.({ provideLinks: (lineNumber, callback) => callback(terminalLineLinks(terminal?.buffer?.active, lineNumber, activateLink)) }));
      subscriptions.push(terminal.onData(fromXterm));
      subscriptions.push(terminal.onResize(size => {
        markScrollback();
        lastSize = `${size.cols}x${size.rows}`;
        if (interactive()) scheduleSize();
      }));
      subscriptions.push(terminal.onScroll?.(publish), terminal.onWriteParsed?.(publish));
      gpu.add(api, terminal, element, () => measured && shown() && element.isConnected);
    };
    // A terminal without a layout box (a hidden tab, a cached console) holds its writes: xterm redraws every row on
    // each scroll and, at zero width, re-measures every glyph with a forced layout of the whole page. The held work
    // runs in order once the terminal is shown again (its next size report, write or update); past HELD_LIMIT characters a
    // reload replaces it.
    const flushHeld = () => {
      if (!held.length && !heldReload) return;
      const pending = held; held = []; heldSize = 0;
      if (heldReload) { heldReload = false; reload(); return; }
      for (const operation of pending) if (!destroyed) operation();
    };
    const xterm = (operation, size = 0) => {
      if (destroyed) return;
      if (shown()) { flushHeld(); return operation(); }
      if (heldReload) return;
      heldSize += size;
      if (load && heldSize > HELD_LIMIT) { held = []; heldSize = 0; heldReload = true; return; }
      held.push(operation);
    };
    const observer = window.ResizeObserver ? new window.ResizeObserver(entries => {
      const box = entries.at(-1)?.contentRect;
      sized = Boolean(box && box.width > 0 && box.height > 0); measured = true;
      gpu.sync(api);
      if (shown()) flushHeld();
      scheduleResize();
    }) : null;
    observer?.observe(host);
    window.addEventListener('resize', scheduleResize);
    // The window the user returns to takes the PTY size back from the other window.
    const refocus = () => { if (visible() && interactive()) { sentSize = ''; scheduleSize(0); } };
    window.addEventListener('focus', refocus);
    // Wrapping a long ANSI stream without line breaks can stall Chromium before xterm loads.
    // Keep the replay for xterm and lay out only a screenful of plain text.
    const renderFallback = () => {
      let pre = element.querySelector('pre');
      if (!pre) { pre = host.ownerDocument.createElement('pre'); pre.className = 'terminal-fallback'; element.append(pre); }
      const preview = replay.slice(-4096) || globalThis.AIWSI18n.text(loading ? 'Terminal yükleniyor…' : 'Henüz terminal çıktısı yok.');
      if (pre.textContent !== preview) pre.textContent = preview;
    };
    // Output not yet handed to xterm (see WRITE_PIECE), oldest first, and whether a piece of it is being parsed.
    let pieces = [], feeding = false;
    const feed = () => {
      const item = pieces[0];
      if (!item || destroyed) { feeding = false; return; }
      const piece = item.data.slice(0, WRITE_PIECE); item.data = item.data.slice(WRITE_PIECE);
      if (!item.data) pieces.shift();
      feeding = true;
      // A piece's answers belong to the output up to its end.
      parse(piece, item.reply === null ? null : item.reply - item.data.length, () => { if (!item.data) item.written?.(); nextTask(feed); }, item.arrived);
    };
    // `reply` is the offset where live output ends, or null for a replay: xterm's answers to it never reach the PTY (see parse).
    const write = (data, written, reply) => {
      if (destroyed || !data) return;
      revision++;
      const arrived = performance.now();
      if (terminal) xterm(() => { if (!feeding && data.length <= WRITE_PIECE) parse(data, reply, written, arrived); else { pieces.push({ data, written, reply, arrived }); if (!feeding) feed(); } }, data.length);
      else { const limit = 1_000_000; fallbackTrimmed ||= replay.length + data.length > limit; replay = (replay + data).slice(-limit); renderFallback(); }
    };
    // A TUI is redrawn at whatever size the PTY had; replaying it all at the final size garbles every earlier frame.
    const replayWithSizes = (output, start, resizes) => {
      const initial = resizes.filter(item => item.offset <= start).at(-1) || resizes[0];
      const steps = resizes.filter(item => item.offset > start && item.offset < start + output.length);
      revision++; const token = ++replayId; replaying = true;
      const done = () => { if (replayId === token || destroyed) replaying = false; if (!destroyed) resize(); };
      const run = (index, from) => {
        if (destroyed || replayId !== token) return done();
        if (index >= steps.length) { parse(output.slice(from), null, done); return; }
        const step = steps[index], at = step.offset - start;
        parse(output.slice(from, at), null, () => {
          if (destroyed || replayId !== token) return done();
          try { terminal.resize(step.cols, step.rows); } catch { /* Keep the current size. */ }
          run(index + 1, at);
        });
      };
      xterm(() => {
        try { terminal.resize(initial.cols, initial.rows); } catch { /* Keep the current size. */ }
        run(0, 0);
      }, output.length);
    };
    const reset = (output, endOffset, resizes) => {
      if (!terminal) { fallbackResizes = resizes; fallbackTrimmed = false; }
      replayId++; replaying = false; held = []; heldSize = 0; heldReload = false; pieces = [];
      if (revision && terminal) xterm(() => { terminal.reset?.(); markScrollback(); });
      replay = ''; position = Number.isFinite(endOffset) ? endOffset : output.length;
      if (terminal && recorded && !interactive() && resizes?.length > 1 && output) { replayWithSizes(output, position - output.length, resizes); return; }
      write(output, undefined, null); if (!terminal) renderFallback();
    };
    // Live output, which ends where the stream stands now; the first after typed keys answers them for the latency measurement.
    const writeLive = data => write(data, keys.length ? latency.answer(current.id, keys.splice(0)) : undefined, position);
    const receive = (offset, data) => {
      if (destroyed || !data) return;
      if (!Number.isFinite(offset)) { position += data.length; writeLive(data); return; }
      if (loading) {
        // Include a per-entry allowance so many tiny writes cannot hold millions of tuples.
        queuedSize += data.length + 64;
        if (queuedSize > HELD_LIMIT) {
          takeQueue();
          missedUntil = Math.max(missedUntil, offset + data.length);
        } else queued.push([offset, data]);
        return;
      }
      const finish = offset + data.length;
      if (finish <= position) return; // Already part of the replay.
      if (offset > position) { reload(); return; } // A chunk was missed: start over from the replay.
      const fresh = data.slice(position - offset);
      position = finish; writeLive(fresh);
    };
    const reload = () => {
      if (!load || destroyed) return;
      const request = loading = (subscriptionFeed?.tail || Promise.resolve()).then(() => !destroyed && loading === request ? load() : null).then(snapshot => {
        if (destroyed || loading !== request) return;
        loading = null; recorded = Number.isInteger(snapshot.cols) && Number.isInteger(snapshot.rows) ? { cols: snapshot.cols, rows: snapshot.rows } : null;
        element.classList.toggle('terminal-recorded', Boolean(recorded) && !interactive());
        if (recorded && !interactive()) resize();
        reset(snapshot.output || '', snapshot.end, snapshot.resizes);
        const pending = takeQueue();
        if (missedUntil > position) { missedUntil = 0; reload(); return; }
        missedUntil = 0;
        for (const [offset, data] of pending) receive(offset, data);
      }).catch(error => { if (loading === request) { loading = null; takeQueue(); missedUntil = 0; onError(error); } });
      if (!terminal) renderFallback();
    };
    const update = (next) => {
      if (destroyed) return;
      const wasInteractive = interactive();
      current = next;
      if (shown()) flushHeld();
      element.classList.toggle('terminal-recorded', Boolean(recorded) && !interactive());
      if (terminal?.options) terminal.options.disableStdin = !interactive();
      if (!terminal) renderFallback();
      if (!wasInteractive && interactive() && lastSize) scheduleSize(0);
      scheduleResize();
    };
    const api = {
      // resize() is batched to the next frame and throttled while a layout is animating.
      // Output written from outside ends where the stream stands now; replayed output (`replayed`) is never answered.
      element, get terminal() { return terminal; }, get fit() { return fit; }, runId: run.id, update, write: (data, written, replayed = false) => write(data, written, replayed ? null : position), resize: scheduleResize, fitNow: resize, receive, reload, visible, interactive,
      /** Text typed for the user (dictation), in order with their keystrokes; the last input tells whether a space is needed. */
      typeText(text) { settle(); send(text.replace(/[\x00-\x1f\x7f]+/g, ' ')); },
      lastInput: () => unsettled || lastSent,
      scrollToBottom() { terminal?.scrollToBottom(); },
      /** Clears the console and the PTY's screen together, so the program goes on drawing from the top. */
      clear() { terminal?.clear(); if (interactive()) Promise.resolve(onClear?.()).catch(() => {}); terminal?.focus(); },
      onViewportChange(listener) { listeners.add(listener); listener(viewport()); return () => listeners.delete(listener); },
      destroy() {
        if (destroyed) return;
        destroyed = true; views.delete(api); syncFeed(); gpu.remove(api); removePreview?.();
        if (sizeOwners.get(current.id) === api) sizeOwners.delete(current.id);
        if (frame !== null) cancelAnimationFrame(frame);
        clearTimeout(fitTimer); clearTimeout(resizeTimer);
        observer?.disconnect(); themeObserver?.disconnect(); window.removeEventListener('resize', scheduleResize); window.removeEventListener('focus', refocus);
        host.removeEventListener('pointerdown', focus); host.removeEventListener('paste', pasteImage, true);
        host.removeEventListener('dragover', dragOver, true); host.removeEventListener('dragleave', dragLeave, true); host.removeEventListener('drop', dropPath, true);
        for (const subscription of subscriptions) subscription?.dispose?.();
        listeners.clear(); terminal?.dispose(); element.remove();
      },
    };
    views.add(api);
    syncFeed();
    const resources = window.AIWSUI?.loadVendors?.('terminal-assets', window.Terminal);
    if (!resources) openTerminal();
    else resources.then(() => {
      if (destroyed) return;
      openTerminal();
      if (!terminal) throw new Error();
      // The existing replay and stream stay connected while the libraries load.
      // If the bounded fallback already trimmed output, read a complete screen.
      if (load && fallbackTrimmed) reload();
      else reset(replay, position, fallbackResizes);
      fallbackResizes = null;
      update(current);
    }).catch(() => { if (!destroyed) onError(new Error(globalThis.AIWSI18n.text('Terminal açılamadı.'))); });
    if (load) { loading = null; reload(); } else reset(output, end);
    update(run);
    // The newest console takes over the PTY size unless the user is typing elsewhere.
    if (interactive() && !sizeOwners.get(run.id)?.visible()) sizeOwners.set(run.id, api);
    return api;
  }
  /** The live terminal view that a focused element belongs to and accepts input, if any. */
  const inputOf = element => [...views].find(view => view.element.contains(element) && view.interactive()) || null;
  window.AIWSTerminal = { create, receive, subscribe, inputOf, setGpu: gpu.setEnabled, gpuTerminals: gpu.active, gpuLimit: GPU_LIMIT, latency };
})();
