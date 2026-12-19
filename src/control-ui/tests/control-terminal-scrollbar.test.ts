import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import headless from '@xterm/headless';
import { Window } from 'happy-dom';
import { afterEach, expect, it, vi } from 'vitest';

// xterm 6 draws its own scrollbar (not the browser's) and shows it only while the pointer is over the terminal: the
// consoles had no visible scrollbar. terminal.js marks a terminal whose buffer has scrollback and hands xterm the
// slider colors of the theme; terminals.css keeps the scrollbar of a marked terminal shown on a track.
const windows: Window[] = [];
afterEach(async () => { for (const window of windows.splice(0)) { await window.happyDOM.abort(); await window.happyDOM.close(); } });
const source = (path: string) => readFile(new URL(path, import.meta.url), 'utf8');

/** A real xterm buffer and parser (the headless build) behind the browser-only calls terminal.js makes. */
class Terminal extends headless.Terminal {
  constructor(options: Record<string, unknown>) { super({ ...options, allowProposedApi: true }); }
  open() {}
  focus() {}
  attachCustomKeyEventHandler() {}
}

async function mount(rows = 5) {
  const window = new Window(); windows.push(window);
  Object.assign(window, { Terminal, requestAnimationFrame: () => 1, cancelAnimationFrame: () => {} });
  window.eval(await source('../terminal.js'));
  const host = window.document.createElement('div'); window.document.body.append(host);
  const view = (window as any).AIWSTerminal.create(host, { run: { id: 'scroll-test', terminalMode: 'pty', status: 'running' }, onInput: vi.fn(), onResize: vi.fn() });
  view.terminal.resize(40, rows);
  return { window, view, element: view.element as HTMLElement };
}

it('marks a terminal while its buffer has scrollback', async () => {
  const { view, element } = await mount();
  view.receive(0, 'one\r\ntwo\r\n');
  await vi.waitFor(() => expect(view.terminal.buffer.active.getLine(1)?.translateToString(true)).toBe('two'));
  expect(element.classList.contains('terminal-scrollback')).toBe(false);
  const lines = Array.from({ length: 20 }, (_, index) => `line ${index}\r\n`).join('');
  view.receive(10, lines);
  await vi.waitFor(() => expect(element.classList.contains('terminal-scrollback')).toBe(true));
  view.clear();
  expect(element.classList.contains('terminal-scrollback')).toBe(false);
  view.destroy();
});

it('gives xterm the scrollbar slider colors of the theme tokens', async () => {
  const window = new Window(); windows.push(window);
  const root = window.document.documentElement;
  const tokens: Record<string, Record<string, string>> = {
    dark: { '--terminal-scrollbar': '#ffffff3d', '--terminal-scrollbar-hover': '#ffffff66', '--terminal-scrollbar-active': '#ffffff80' },
    light: { '--terminal-scrollbar': '#18181b3d', '--terminal-scrollbar-hover': '#18181b66', '--terminal-scrollbar-active': '#18181b80' },
  };
  root.dataset.theme = 'dark';
  Object.assign(window, { Terminal, requestAnimationFrame: () => 1, cancelAnimationFrame: () => {}, getComputedStyle: () => ({ getPropertyValue: (name: string) => tokens[root.dataset.theme as string]![name] || '' }) });
  window.eval(await source('../terminal.js'));
  const host = window.document.createElement('div'); window.document.body.append(host);
  const view = (window as any).AIWSTerminal.create(host, { run: { id: 'theme-test', terminalMode: 'pty', status: 'running' }, onInput: vi.fn(), onResize: vi.fn() });
  expect(view.terminal.options.theme).toMatchObject({ scrollbarSliderBackground: '#ffffff3d', scrollbarSliderHoverBackground: '#ffffff66', scrollbarSliderActiveBackground: '#ffffff80' });
  root.dataset.theme = 'light';
  await vi.waitFor(() => expect(view.terminal.options.theme.scrollbarSliderBackground).toBe('#18181b3d'));
  expect(view.terminal.options.theme).toMatchObject({ scrollbarSliderHoverBackground: '#18181b66', scrollbarSliderActiveBackground: '#18181b80' });
  // A view off the page during a switch (a hidden tab, a minimized pane) takes the new colors when it is shown again.
  host.remove(); root.dataset.theme = 'dark';
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(view.terminal.options.theme.scrollbarSliderBackground).toBe('#18181b3d');
  window.document.body.append(host); view.fitNow();
  expect(view.terminal.options.theme.scrollbarSliderBackground).toBe('#ffffff3d');
  view.destroy();
});

it('keeps the scrollbar of a terminal with scrollback shown on a track, in both themes', async () => {
  const window = new Window(); windows.push(window);
  const document = window.document;
  const xtermCss = await readFile(createRequire(import.meta.url).resolve('@xterm/xterm/css/xterm.css'), 'utf8');
  const style = document.createElement('style');
  style.textContent = [await source('../styles.css'), xtermCss, await source('../styles/terminals.css')].join('\n');
  document.head.append(style);
  // The scrollbar as xterm builds it once the pointer has left the terminal (and before it first comes over it).
  document.body.innerHTML = ['terminal-instance terminal-scrollback', 'terminal-instance'].map(name =>
    `<div class="${name}"><div class="xterm"><div class="xterm-scrollable-element"><div class="xterm-screen"></div><div class="invisible scrollbar vertical fade"><div class="slider"></div></div></div></div></div>`).join('');
  const [marked, plain] = [...document.querySelectorAll('.scrollbar.vertical')].map(bar => window.getComputedStyle(bar as any));
  const token = (name: string) => window.getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const tracks: string[] = [];
  for (const theme of ['dark', 'light']) {
    document.documentElement.dataset.theme = theme;
    expect(marked!.opacity).toBe('1');
    expect(marked!.pointerEvents).toBe('auto');
    tracks.push(token('--terminal-scrollbar-track'));
    expect(marked!.backgroundColor).toBe(tracks.at(-1));
    // Without scrollback xterm's own rule hides it (its slider would fill the whole track).
    expect(plain!.opacity).toBe('0');
  }
  // Each theme has its own track color.
  expect(tracks[0]).not.toBe(''); expect(tracks[1]).not.toBe(''); expect(tracks[0]).not.toBe(tracks[1]);
});
