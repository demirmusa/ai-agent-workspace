import { readFile } from 'node:fs/promises';
import headless from '@xterm/headless';
import { Window } from 'happy-dom';
import { afterEach, expect, it, vi } from 'vitest';

// Programs ask the terminal questions in their output (device attributes `ESC[c`, cursor position `ESC[6n`, ...) and
// xterm answers them through onData. A replay holds such questions too: answered again after a reload, the answer
// (`ESC[?1;2c`) reached the shell as typed text. Only answers to live output may reach the PTY; typed input always does.
const windows: Window[] = [];
afterEach(async () => { for (const window of windows.splice(0)) { await window.happyDOM.abort(); await window.happyDOM.close(); } });

const DA = '\x1b[c', DA_ANSWER = '\x1b[?1;2c', DSR = '\x1b[6n';

/** A real xterm parser (the headless build) behind the browser-only calls terminal.js makes. */
class Terminal extends headless.Terminal {
  constructor(options: Record<string, unknown>) { super({ ...options, allowProposedApi: true }); }
  open() {}
  focus() {}
  attachCustomKeyEventHandler() {}
}

async function mount(snapshot: { output: string; end: number }) {
  const window = new Window(); windows.push(window);
  Object.assign(window, { Terminal, requestAnimationFrame: () => 1, cancelAnimationFrame: () => {} });
  window.eval(await readFile(new URL('../terminal.js', import.meta.url), 'utf8'));
  const host = window.document.createElement('div'); window.document.body.append(host);
  const onInput = vi.fn(async (_data: string) => {});
  const view = (window as any).AIWSTerminal.create(host, { run: { id: 'query-test', terminalMode: 'pty', status: 'running' }, onInput, onResize: vi.fn(), load: async () => snapshot });
  const sent = () => onInput.mock.calls.map(call => call[0]).join('');
  /** Resolves once xterm has parsed everything written so far. */
  const parsed = () => new Promise<void>(resolve => view.terminal.write('', resolve));
  const text = () => { const buffer = view.terminal.buffer.active; return Array.from({ length: buffer.length }, (_, index) => buffer.getLine(index)?.translateToString(true)).join('\n'); };
  return { view, sent, parsed, text, type: (data: string) => view.terminal.input(data, true) };
}

it('does not send the answers to queries in replayed output to the PTY, but answers live queries', async () => {
  const output = `PS C:\\> ${DA}${DSR}\x1b]10;?\x07claude${DA}\r\nPS C:\\> `;
  const { view, sent, parsed } = await mount({ output, end: output.length });
  await vi.waitFor(() => expect(view.terminal.buffer.active.getLine(1)?.translateToString(true)).toBe('PS C:\\> '));
  await parsed(); await Promise.resolve();
  expect(sent()).toBe('');
  // A program asking now gets its answer.
  view.receive(output.length, DA);
  await parsed();
  await vi.waitFor(() => expect(sent()).toBe(DA_ANSWER));
  view.receive(output.length + DA.length, DSR);
  await vi.waitFor(() => expect(sent()).toBe(`${DA_ANSWER}\x1b[2;9R`));
  view.destroy();
});

it('sends what the user types while a long replay is parsed, without the replay\'s answers', async () => {
  // Longer than one piece (32768 characters), so the replay is parsed over several tasks with room for a key between them.
  const output = Array.from({ length: 4000 }, (_, index) => `line ${index} ${DA}\r\n`).join('');
  const { view, sent, text, type } = await mount({ output, end: output.length });
  await vi.waitFor(() => expect(view.terminal.buffer.active.length).toBeGreaterThan(1));
  expect(text()).not.toContain('line 3999');
  type('ls');
  await vi.waitFor(() => expect(text()).toContain('line 3999'));
  await Promise.resolve();
  expect(sent()).toBe('ls');
  view.destroy();
});

it('drops the answers of a replay that follows output written in the same task, and keeps that output\'s answers', async () => {
  const { view, sent, parsed } = await mount({ output: '', end: 0 });
  await parsed();
  // Live output still queued in xterm when a reload replaces the screen: its answer belongs to the live program.
  view.write(DA);
  view.write(`old ${DA}`, undefined, true);
  await parsed(); await Promise.resolve();
  expect(sent()).toBe(DA_ANSWER);
  view.destroy();
});
