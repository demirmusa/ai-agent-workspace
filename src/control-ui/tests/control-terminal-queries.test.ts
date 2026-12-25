import { readFile } from 'node:fs/promises';
import headless from '@xterm/headless';
import { Window } from 'happy-dom';
import { afterEach, expect, it, vi } from 'vitest';

// Programs ask the terminal questions in their output (device attributes `ESC[c`, cursor position `ESC[6n`, modes,
// colors) and xterm answers them through onData. An answer that comes when the program no longer waits for it is read as
// typed text, and the shell or the agent's prompt shows `[?1;2c]11;rgb:1616/1515/1818\`. Only output parsed as it arrives
// is answered, and each answer names the offset where that output ended, so the service passes on only the first answer
// of the program's consoles. Output parsed more than 1.5 s after it arrived (held while the console was hidden, or late
// in a page in the background) and replayed output are not answered; a page in the background that parses in time still
// answers, as it may be the only console. Typed input always goes out, without an offset.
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
  // The console's clock, moved ahead by `later` to make output arrive long before xterm parses it.
  const now = window.performance.now.bind(window.performance); let skew = 0;
  Object.defineProperty(window.performance, 'now', { configurable: true, value: () => now() + skew });
  window.eval(await readFile(new URL('../terminal.js', import.meta.url), 'utf8'));
  const host = window.document.createElement('div'); window.document.body.append(host);
  const onInput = vi.fn(async (_data: string, _reply?: number) => {});
  const view = (window as any).AIWSTerminal.create(host, { run: { id: 'query-test', terminalMode: 'pty', status: 'running' }, onInput, onResize: vi.fn(), load: async () => snapshot });
  const sent = () => onInput.mock.calls.map(call => call[0]).join('');
  /** Each input request: its data and, for answers, the output offset they answer. */
  const requests = () => onInput.mock.calls.map(([data, reply]) => [data, reply]);
  /** Resolves once xterm has parsed everything written so far. */
  const parsed = () => new Promise<void>(resolve => view.terminal.write('', resolve));
  const text = () => { const buffer = view.terminal.buffer.active; return Array.from({ length: buffer.length }, (_, index) => buffer.getLine(index)?.translateToString(true)).join('\n'); };
  return { view, host, onInput, sent, requests, parsed, text, type: (data: string) => view.terminal.input(data, true), later: (ms: number) => { skew += ms; } };
}

it('does not send the answers to queries in replayed output to the PTY, but answers live queries', async () => {
  const output = `PS C:\\> ${DA}${DSR}\x1b]10;?\x07claude${DA}\r\nPS C:\\> `;
  const { view, sent, requests, parsed } = await mount({ output, end: output.length });
  await vi.waitFor(() => expect(view.terminal.buffer.active.getLine(1)?.translateToString(true)).toBe('PS C:\\> '));
  await parsed(); await Promise.resolve();
  expect(sent()).toBe('');
  // A program asking now gets its answer.
  view.receive(output.length, DA);
  await parsed();
  await vi.waitFor(() => expect(sent()).toBe(DA_ANSWER));
  view.receive(output.length + DA.length, DSR);
  await vi.waitFor(() => expect(sent()).toBe(`${DA_ANSWER}\x1b[2;9R`));
  expect(requests()).toEqual([[DA_ANSWER, output.length + DA.length], ['\x1b[2;9R', output.length + DA.length + DSR.length]]);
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

it('does not answer the queries in live output held while the console was hidden', async () => {
  const { view, host, sent, requests, parsed, text, later } = await mount({ output: 'PS C:\\> ', end: 8 });
  await vi.waitFor(() => expect(text()).toContain('PS C:\\>'));
  // The console is in a hidden tab while a program starts and asks; the program stops waiting for an answer.
  host.hidden = true;
  view.receive(8, `${DA}\x1b[?2004$p\x1b]11;?\x1b\\claude`);
  await parsed(); await Promise.resolve();
  expect(text()).not.toContain('claude');
  later(2500);
  // Shown again, the console draws what it held, and the program does not get late answers as typed text.
  host.hidden = false; view.fitNow();
  await vi.waitFor(() => expect(text()).toContain('claude'));
  await parsed(); await Promise.resolve();
  expect(sent()).toBe('');
  // Shown, it answers again.
  const end = 8 + `${DA}\x1b[?2004$p\x1b]11;?\x1b\\claude`.length;
  view.receive(end, `\x1b[?2004$p${DA}`);
  await vi.waitFor(() => expect(requests()).toEqual([[`\x1b[?2004;2$y${DA_ANSWER}`, end + DA.length + 9]]));
  view.destroy();
});

it('sends typed keys apart from the answers, and answers a live flood per piece with the offset where the piece ends', async () => {
  const { view, requests, parsed, type } = await mount({ output: '', end: 0 });
  await parsed();
  type('l');
  // Longer than one piece (32768 characters): a question at its start and one at its end.
  const flood = `${DA}${'x'.repeat(40_000)}${DA}`;
  view.receive(0, flood);
  type('s');
  await vi.waitFor(() => expect(requests()).toHaveLength(4));
  expect(requests()).toEqual([['l', undefined], [DA_ANSWER, 32768], ['s', undefined], [DA_ANSWER, flood.length]]);
  view.destroy();
});

it('answers in a page in the background while it parses in time, and not once it parses late', async () => {
  const { view, host, sent, requests, parsed, text, later } = await mount({ output: 'PS C:\\> ', end: 8 });
  await vi.waitFor(() => expect(text()).toContain('PS C:\\>'));
  // Another browser tab or a minimized window, and the only console of the terminal: a program starting now gets its answers.
  Object.defineProperty(host.ownerDocument, 'hidden', { configurable: true, value: true });
  view.receive(8, DA);
  await vi.waitFor(() => expect(requests()).toEqual([[DA_ANSWER, 8 + DA.length]]));
  // The browser slowed the page's timers down, and xterm parses the next question late: the program no longer waits.
  view.receive(8 + DA.length, `\x1b]11;?\x1b\\${DA}`);
  later(2500);
  await parsed(); await Promise.resolve();
  expect(sent()).toBe(DA_ANSWER);
  view.destroy();
});

it('sends unanswered input again under the same id and drops it after an answered error', async () => {
  const { view, onInput, type } = await mount({ output: '', end: 0 });
  onInput.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  type('a');
  await vi.waitFor(() => expect(onInput).toHaveBeenCalledTimes(2));
  const calls = onInput.mock.calls as unknown as [string, number | undefined, { id: string }][];
  expect(calls[1]![0]).toBe('a');
  expect(calls[1]![2].id).toBe(calls[0]![2].id);
  onInput.mockRejectedValueOnce(Object.assign(new Error('gone'), { status: 409 }));
  type('b');
  await vi.waitFor(() => expect(onInput).toHaveBeenCalledTimes(3));
  await new Promise(resolve => setTimeout(resolve, 500));
  expect(onInput).toHaveBeenCalledTimes(3);
  view.destroy();
});

