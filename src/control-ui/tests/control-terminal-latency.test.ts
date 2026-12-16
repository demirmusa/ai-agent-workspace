import { readFile } from 'node:fs/promises';
import { Window } from 'happy-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

// terminal.js with a fake xterm: the input latency measurement (a debug tool, off by default) times a key from its keydown
// to the first live output xterm has written after it, per run, and records nothing while it is off. A flood reaches xterm
// in pieces, so other terminals' keys and echoes are not held up behind its parsing.
const windows: Window[] = [];
afterEach(async () => { for (const window of windows.splice(0)) { await window.happyDOM.abort(); await window.happyDOM.close(); } });

type Samples = { written: { n: number; p50?: number; p95?: number; max?: number }; frame: { n: number }; samples: { written: number[]; frame: number[] } };

async function mount() {
  const window = new Window(); windows.push(window);
  const document = window.document as unknown as Document;
  const frames: Array<(time: number) => void> = [];
  let now = 0;
  class FakeTerminal {
    element: HTMLElement | null = null; keys: ((event: { type: string; timeStamp: number; ctrlKey?: boolean; key: string }) => boolean) | null = null; input: ((data: string) => void) | null = null;
    written: string[] = [];
    constructor(readonly options: Record<string, unknown>) {}
    open(target: HTMLElement) { this.element = target; }
    loadAddon() {}
    attachCustomKeyEventHandler(handler: FakeTerminal['keys']) { this.keys = handler; }
    focus() {}
    onData(listener: (data: string) => void) { this.input = listener; return { dispose() {} }; }
    onResize() { return { dispose() {} }; }
    write(data: string, done?: () => void) { this.written.push(data); done?.(); }
    dispose() {}
  }
  Object.assign(window, { Terminal: FakeTerminal, requestAnimationFrame: (callback: (time: number) => void) => { frames.push(callback); return frames.length; }, cancelAnimationFrame: () => {} });
  window.eval(await readFile(new URL('../terminal.js', import.meta.url), 'utf8'));
  Object.defineProperty(window.performance, 'now', { configurable: true, value: () => now });
  const AIWSTerminal = (window as unknown as { AIWSTerminal: { create: (host: HTMLElement, options: unknown) => any; latency: { recording: boolean; start(): void; stop(): Record<string, Samples> } } }).AIWSTerminal;
  const open = (id: string) => {
    const host = document.createElement('div'); document.body.append(host);
    const view = AIWSTerminal.create(host, { run: { id, terminalMode: 'pty', status: 'running' }, onInput: vi.fn(), onResize: vi.fn() });
    return view as { terminal: FakeTerminal; receive(offset: number, data: string): void };
  };
  // A key as the browser delivers it to xterm: the keydown, then the data xterm sends for it.
  const type = (view: { terminal: FakeTerminal }, key: string, at: number) => { view.terminal.keys!({ type: 'keydown', timeStamp: at, key }); view.terminal.input!(key); };
  const frame = (time: number) => { for (const callback of frames.splice(0)) callback(time); };
  return { AIWSTerminal, open, type, frame, setNow: (value: number) => { now = value; } };
}

describe('terminal input latency', () => {
  it('times each key from keydown to the first live output written after it, per run', async () => {
    const { AIWSTerminal, open, type, frame, setNow } = await mount();
    const shell = open('run-shell'), other = open('run-other');
    expect(AIWSTerminal.latency.recording).toBe(false);
    AIWSTerminal.latency.start();
    expect(AIWSTerminal.latency.recording).toBe(true);
    type(shell, 'a', 100);
    // Output of another terminal does not answer the key.
    other.receive(0, 'busy');
    setNow(112); shell.receive(0, 'a'); frame(118);
    // Two keys typed before the echo arrives are both answered by it.
    type(shell, 'b', 200); type(shell, 'c', 205);
    setNow(230); shell.receive(1, 'bc'); frame(240);
    // Output nobody typed for is not a sample.
    setNow(300); shell.receive(3, 'prompt'); frame(310);
    const result = AIWSTerminal.latency.stop();
    expect(AIWSTerminal.latency.recording).toBe(false);
    expect(Object.keys(result)).toEqual(['run-shell']);
    expect(result['run-shell']!.samples.written).toEqual([12, 30, 25]);
    expect(result['run-shell']!.samples.frame).toEqual([18, 40, 35]);
    expect(result['run-shell']!.written).toEqual({ n: 3, p50: 25, p95: 30, max: 30 });
    expect(shell.terminal.written.join('')).toBe('abcprompt');
  });

  it('hands a flood to xterm in pieces, one per task, behind which later output waits, and small output at once', async () => {
    const { open } = await mount();
    const flood = open('run-flood'), other = open('run-other');
    const big = Array.from({ length: 100_000 }, (_, index) => String.fromCharCode(97 + index % 26)).join('');
    flood.receive(0, big); flood.receive(big.length, 'tail');
    // Only the first piece is parsed in this task; the rest and the output that followed come in later tasks, in order.
    expect(flood.terminal.written).toEqual([big.slice(0, 32768)]);
    other.receive(0, 'echo');
    expect(other.terminal.written).toEqual(['echo']);
    await vi.waitFor(() => expect(flood.terminal.written.join('')).toBe(`${big}tail`));
    expect(flood.terminal.written.map(piece => piece.length)).toEqual([32768, 32768, 32768, 1696, 4]);
    // Once the flood is through, small output goes straight in again.
    flood.receive(big.length + 4, '!');
    expect(flood.terminal.written.at(-1)).toBe('!');
  });

  it('records nothing while it is off', async () => {
    const { AIWSTerminal, open, type, frame, setNow } = await mount();
    const shell = open('run-shell');
    type(shell, 'a', 100);
    setNow(110); shell.receive(0, 'a'); frame(115);
    // A key typed before the measurement started is not counted either.
    type(shell, 'b', 120);
    AIWSTerminal.latency.start();
    setNow(130); shell.receive(1, 'b'); frame(135);
    expect(AIWSTerminal.latency.stop()).toEqual({});
  });
});
