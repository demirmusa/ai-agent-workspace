import { readFile } from 'node:fs/promises';
import { Window } from 'happy-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

// terminal.js with a fake xterm, a fake WebGL addon and a resize observer the test drives: the GPU owner must hand
// WebGL contexts only to shown terminals, at most twelve, take them back when a terminal is hidden or closed, and fall
// back to the DOM renderer for good when WebGL cannot start or loses its context.
const windows: Window[] = [];
afterEach(async () => { for (const window of windows.splice(0)) { await window.happyDOM.abort(); await window.happyDOM.close(); } });

async function mount({ supported = true } = {}) {
  const window = new Window(); windows.push(window);
  const document = window.document as unknown as Document;
  const state = { supported, lostContexts: 0, fits: 0 };
  const frames: Array<() => void> = [];
  class FakeFit { activate() {} fit() { state.fits++; } }
  const addons: FakeWebgl[] = [], writes: string[] = [];
  class FakeWebgl {
    canvas: HTMLCanvasElement | null = null; disposed = false; atlasClears = 0; lose: (() => void) | null = null;
    constructor() { addons.push(this); }
    activate(terminal: FakeTerminal) {
      if (!state.supported) throw new Error('WebGL2 not supported');
      const canvas = document.createElement('canvas');
      (canvas as unknown as { getContext: (type: string) => unknown }).getContext = (type: string) => type === 'webgl2' ? { getExtension: (name: string) => name === 'WEBGL_lose_context' ? { loseContext: () => { state.lostContexts++; } } : null } : null;
      terminal.element!.append(canvas); this.canvas = canvas;
    }
    onContextLoss(listener: () => void) { this.lose = listener; return { dispose() {} }; }
    clearTextureAtlas() { this.atlasClears++; }
    dispose() { this.disposed = true; this.canvas?.remove(); }
  }
  class FakeTerminal {
    element: HTMLElement | null = null; addons: FakeWebgl[] = []; input: ((data: string) => void) | null = null;
    constructor(readonly options: Record<string, unknown>) {}
    open(target: HTMLElement) { this.element = target; }
    loadAddon(addon: FakeWebgl | FakeFit) { if (addon instanceof FakeFit) return; this.addons.push(addon); addon.activate(this); }
    attachCustomKeyEventHandler() {}
    focus() {}
    onData(listener: (data: string) => void) { this.input = listener; return { dispose() {} }; }
    onResize() { return { dispose() {} }; }
    write(data: string) { writes.push(data); }
    dispose() { for (const addon of this.addons) if (!addon.disposed) addon.dispose(); }
  }
  const observed = new Map<Element, (entries: unknown[]) => void>();
  class FakeResizeObserver {
    constructor(readonly callback: (entries: unknown[]) => void) {}
    observe(target: Element) { observed.set(target, this.callback); }
    disconnect() {}
  }
  const ratioListeners: Array<() => void> = [];
  Object.assign(window, {
    Terminal: FakeTerminal, WebglAddon: { WebglAddon: FakeWebgl }, FitAddon: { FitAddon: FakeFit }, ResizeObserver: FakeResizeObserver,
    requestAnimationFrame: (callback: () => void) => frames.push(callback), cancelAnimationFrame: () => {},
    matchMedia: () => ({ addEventListener: (_type: string, listener: () => void) => ratioListeners.push(listener) }),
  });
  window.eval(await readFile(new URL('../terminal.js', import.meta.url), 'utf8'));
  const AIWSTerminal = (window as unknown as { AIWSTerminal: { create: (host: HTMLElement, options: unknown) => any; setGpu: (enabled: boolean) => void; gpuTerminals: () => number; gpuLimit: number } }).AIWSTerminal;
  const open = (id: string, onInput = vi.fn()) => {
    const host = document.createElement('div'); document.body.append(host);
    const view = AIWSTerminal.create(host, { run: { id, terminalMode: 'pty', status: 'running' }, onInput, onResize: vi.fn() });
    return { host, view, onInput };
  };
  // The size report the browser sends when a terminal gets a layout box or loses it.
  const size = (host: Element, width: number, height: number) => observed.get(host)!([{ contentRect: { width, height } }]);
  const show = (host: Element) => size(host, 640, 320), hide = (host: Element) => size(host, 0, 0);
  const gpuOf = (view: { terminal: FakeTerminal }) => view.terminal.addons.find(addon => !addon.disposed && addon.canvas) || null;
  const frame = () => { for (const callback of frames.splice(0)) callback(); };
  return { window, document, state, addons, writes, AIWSTerminal, open, show, hide, size, gpuOf, ratioListeners, frame };
}

describe('terminal GPU rendering', () => {
  it('subscribes before reading a replay and shares one subscription across duplicate terminal views', async () => {
    const { window, document, AIWSTerminal, open } = await mount();
    const sent: string[][] = [];
    let accept!: () => void;
    const pending = new Promise<void>(resolve => { accept = resolve; });
    (window as any).AIWSTerminal.subscribe((ids: string[]) => { sent.push(ids); return pending; });
    const load = vi.fn().mockResolvedValue({ output: 'ready', end: 5 });
    const host = document.createElement('div'); document.body.append(host);
    const a = AIWSTerminal.create(host, { run: { id: 'a', terminalMode: 'pty', status: 'running' }, load, onResize: vi.fn() });
    const duplicate = open('a').view;
    await vi.waitFor(() => expect(sent).toEqual([['a']]));
    expect(load).not.toHaveBeenCalled();
    a.receive(5, 'x'.repeat(4_000_001));
    accept();
    // The delayed replay did not cover the overflow, so recover from a new snapshot.
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    (window as any).AIWSTerminal.subscribe();
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(3));
    (window as any).AIWSTerminal.subscribe((ids: string[]) => sent.push(ids));
    a.destroy(); duplicate.destroy();
    await vi.waitFor(() => expect(sent).toEqual([['a'], []]));
  });

  it('upgrades in place with the current output when xterm arrives and ignores closed panes', async () => {
    const { window, open, writes } = await mount();
    const Terminal = (window as any).Terminal;
    let ready!: () => void;
    const resources = new Promise<void>(resolve => { ready = resolve; });
    Object.assign(window, { Terminal: undefined, AIWSUI: { loadVendors: () => resources }, AIWSI18n: { text: (value: string) => value } });
    const current = open('live').view, closed = open('closed').view;
    current.receive(0, 'early'); closed.destroy();
    expect(current.element.textContent).toBe('early');
    const history = '\x1b[32mstatus\x1b[0m'.repeat(1000);
    current.receive(5, history);
    expect(current.element.textContent).toBe(history.slice(-4096));
    Object.assign(window, { Terminal }); ready(); await resources;
    expect(current.terminal).toBeInstanceOf(Terminal);
    expect(closed.terminal).toBeNull();
    current.receive(5 + history.length, 'late');
    expect(writes).toEqual(['early' + history, 'late']);
    current.destroy();
  });
  it('gives WebGL only to shown terminals, at most twelve, and passes a context on when a terminal is hidden or closed', async () => {
    const { AIWSTerminal, open, show, hide, size, gpuOf, state, document } = await mount();
    expect(AIWSTerminal.gpuLimit).toBe(12);
    const terminals = Array.from({ length: 14 }, (_, index) => open(`run-${index}`));
    // Nothing takes a context before the first size report: a console may have been created in a hidden place.
    expect(AIWSTerminal.gpuTerminals()).toBe(0);
    hide(terminals[0]!.host);
    expect(gpuOf(terminals[0]!.view)).toBeNull();
    for (const { host } of terminals) show(host);
    expect(AIWSTerminal.gpuTerminals()).toBe(12);
    expect(terminals.map(({ view }) => Boolean(gpuOf(view)))).toEqual([...Array(12).fill(true), false, false]);
    // The two beyond the limit still work, on the DOM renderer.
    terminals[13]!.view.write('beyond the limit');
    terminals[13]!.view.terminal.input('x');
    await vi.waitFor(() => expect(terminals[13]!.onInput).toHaveBeenCalledWith('x', undefined, expect.anything()));

    // Hiding a terminal frees its context at once and the oldest waiting terminal takes it.
    const hidden = gpuOf(terminals[2]!.view)!;
    hide(terminals[2]!.host);
    expect(hidden.disposed).toBe(true);
    expect(state.lostContexts).toBe(1);
    expect(gpuOf(terminals[12]!.view)).not.toBeNull();
    expect(AIWSTerminal.gpuTerminals()).toBe(12);
    // Shown again, it waits for a free context.
    show(terminals[2]!.host);
    expect(gpuOf(terminals[2]!.view)).toBeNull();

    // A [hidden] ancestor counts as hidden even before a size report says so.
    const wrapper = document.createElement('section'); document.body.append(wrapper); wrapper.append(terminals[3]!.host);
    wrapper.hidden = true; size(terminals[3]!.host, 640, 320);
    expect(gpuOf(terminals[3]!.view)).toBeNull();
    expect(gpuOf(terminals[2]!.view)).not.toBeNull();

    // Closing a terminal frees its context too.
    terminals[4]!.view.destroy();
    expect(state.lostContexts).toBe(3);
    expect(gpuOf(terminals[13]!.view)).not.toBeNull();
    expect(AIWSTerminal.gpuTerminals()).toBe(12);
  });

  it('turns GPU rendering off and on again for every terminal from the setting', async () => {
    const { AIWSTerminal, open, show, gpuOf } = await mount();
    const terminals = Array.from({ length: 3 }, (_, index) => open(`run-${index}`));
    for (const { host } of terminals) show(host);
    expect(AIWSTerminal.gpuTerminals()).toBe(3);
    AIWSTerminal.setGpu(false);
    expect(AIWSTerminal.gpuTerminals()).toBe(0);
    expect(terminals.every(({ view }) => !gpuOf(view))).toBe(true);
    const later = open('run-later'); show(later.host);
    expect(gpuOf(later.view)).toBeNull();
    AIWSTerminal.setGpu(true);
    expect(AIWSTerminal.gpuTerminals()).toBe(4);
  });

  it('keeps the DOM renderer silently when WebGL cannot start and does not try again', async () => {
    const { AIWSTerminal, open, show, hide, addons, writes, state } = await mount({ supported: false });
    const { host, view, onInput } = open('no-webgl');
    expect(() => show(host)).not.toThrow();
    expect(addons).toHaveLength(1);
    expect(addons[0]!.disposed).toBe(true);
    expect(AIWSTerminal.gpuTerminals()).toBe(0);
    hide(host); show(host);
    expect(addons).toHaveLength(1);
    view.write('still drawn');
    expect(writes).toContain('still drawn');
    view.terminal.input('y');
    await vi.waitFor(() => expect(onInput).toHaveBeenCalledWith('y', undefined, expect.anything()));
    // Another terminal still tries once on its own.
    state.supported = true;
    const other = open('webgl'); show(other.host);
    expect(AIWSTerminal.gpuTerminals()).toBe(1);
  });

  it('falls back to the DOM renderer after a lost context, keeps the terminal usable and never re-creates its renderer', async () => {
    const { AIWSTerminal, open, show, hide, gpuOf, addons, writes } = await mount();
    const terminals = Array.from({ length: 13 }, (_, index) => open(`run-${index}`));
    for (const { host } of terminals) show(host);
    expect(gpuOf(terminals[12]!.view)).toBeNull();
    const addon = gpuOf(terminals[0]!.view)!;
    expect(() => addon.lose!()).not.toThrow();
    expect(addon.disposed).toBe(true);
    expect(gpuOf(terminals[0]!.view)).toBeNull();
    // The freed context goes to the terminal that was waiting.
    expect(gpuOf(terminals[12]!.view)).not.toBeNull();
    expect(AIWSTerminal.gpuTerminals()).toBe(12);
    terminals[0]!.view.write('after the loss');
    expect(writes).toContain('after the loss');
    terminals[0]!.view.terminal.input('z');
    await vi.waitFor(() => expect(terminals[0]!.onInput).toHaveBeenCalledWith('z', undefined, expect.anything()));
    // Hidden and shown again, or offered a free context, it stays on the DOM renderer.
    const created = addons.length;
    hide(terminals[0]!.host); show(terminals[0]!.host);
    terminals[5]!.view.destroy();
    expect(addons.length).toBe(created);
    expect(gpuOf(terminals[0]!.view)).toBeNull();
  });

  it('fits a terminal again whenever its renderer changes, since the two measure the cells differently', async () => {
    const { AIWSTerminal, open, show, gpuOf, state, frame } = await mount();
    const { host, view } = open('run-fit');
    show(host); frame();
    expect(gpuOf(view)).not.toBeNull();
    // Let the fit that follows the first one (while a layout settles) run.
    await new Promise(resolve => setTimeout(resolve, 150));
    const fitted = state.fits;
    AIWSTerminal.setGpu(false); frame();
    expect(state.fits).toBe(fitted + 1);
    await new Promise(resolve => setTimeout(resolve, 150));
    AIWSTerminal.setGpu(true); frame();
    expect(gpuOf(view)).not.toBeNull();
    expect(state.fits).toBeGreaterThan(fitted + 1);
  });

  it('redraws the GPU glyph atlas when the theme or the pixel ratio changes', async () => {
    const { window, open, show, gpuOf, ratioListeners } = await mount();
    const first = open('theme-a'), second = open('theme-b');
    show(first.host); show(second.host);
    const atlases = [gpuOf(first.view)!, gpuOf(second.view)!];
    window.document.documentElement.dataset.theme = 'light';
    await vi.waitFor(() => expect(atlases.map(addon => addon.atlasClears)).toEqual([1, 1]));
    window.document.documentElement.dataset.pluginTheme = 'paper';
    await vi.waitFor(() => expect(atlases.map(addon => addon.atlasClears)).toEqual([2, 2]));
    // A zoom changes the device pixel ratio; the watch moves on to the new ratio.
    expect(ratioListeners).toHaveLength(1);
    ratioListeners[0]!();
    expect(atlases.map(addon => addon.atlasClears)).toEqual([3, 3]);
    expect(ratioListeners).toHaveLength(2);
  });
});
