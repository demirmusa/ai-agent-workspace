import { afterEach, describe, expect, it, vi } from 'vitest';
import { StateBroadcaster } from '../service/broadcaster.js';
import type { ControlStore } from '../store.js';
import { StateChanges } from '../state-changes.js';

// PTY output relayed to clients: the first chunk of a quiet run goes out on the next turn, not after a timer (an echo
// must not wait for one), and what follows within 16 ms is merged into one message that keeps the first chunk's offset.
type Chunk = { runId: string; offset: number; data: string };
afterEach(() => { vi.useRealTimers(); });

function relay() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setImmediate', 'clearImmediate', 'performance'] });
  const chunks: Chunk[] = [];
  const store = { state: { runs: [] }, journal: { onAppend: () => () => {}, cursor: () => ({ events: 0, messages: 0 }) }, changes: new StateChanges(), scheduleSave: () => {} } as unknown as ControlStore;
  const broadcaster = new StateBroadcaster(store, (event, value) => { if (event === 'terminal') chunks.push(value as Chunk); }, () => ({}) as never);
  return { broadcaster, chunks };
}

describe('terminal output relay', () => {
  it('sends a quiet run\'s chunk on the next turn and batches what follows within the interval', () => {
    const { broadcaster, chunks } = relay();
    broadcaster.terminal('run_a', 0, 'a');
    expect(chunks).toEqual([]);
    vi.advanceTimersToNextTimer(); // the immediate, no time passes
    expect(chunks).toEqual([{ runId: 'run_a', offset: 0, data: 'a' }]);
    expect(performance.now()).toBe(0);
    // Within the interval: held for the timer, merged into one message.
    vi.advanceTimersByTime(5);
    broadcaster.terminal('run_a', 1, 'b'); broadcaster.terminal('run_a', 2, 'c');
    vi.advanceTimersByTime(15);
    expect(chunks).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(chunks).toEqual([{ runId: 'run_a', offset: 0, data: 'a' }, { runId: 'run_a', offset: 1, data: 'bc' }]);
    // Quiet again after the interval: the next chunk goes on the next turn.
    vi.advanceTimersByTime(40);
    broadcaster.terminal('run_a', 3, 'd');
    vi.advanceTimersToNextTimer();
    expect(chunks.at(-1)).toEqual({ runId: 'run_a', offset: 3, data: 'd' });
    broadcaster.close();
  });

  it('does not hold one run\'s echo behind another run\'s busy output', () => {
    const { broadcaster, chunks } = relay();
    broadcaster.terminal('run_busy', 0, 'x'); vi.advanceTimersToNextTimer();
    vi.advanceTimersByTime(2);
    broadcaster.terminal('run_busy', 1, 'y'); // within its interval: waits for the timer
    broadcaster.terminal('run_echo', 0, 'k'); // quiet: next turn
    vi.advanceTimersToNextTimer();
    expect(performance.now()).toBe(2);
    expect(chunks.map((chunk) => `${chunk.runId}:${chunk.data}`)).toEqual(['run_busy:x', 'run_busy:y', 'run_echo:k']);
    broadcaster.close();
  });

  it('sends a chunk at once when it does not continue the pending one, and nothing after close', () => {
    const { broadcaster, chunks } = relay();
    broadcaster.terminal('run_a', 0, 'abc');
    broadcaster.terminal('run_a', 10, 'z'); // a gap in the offsets: the pending chunk goes first, unmerged
    expect(chunks).toEqual([{ runId: 'run_a', offset: 0, data: 'abc' }]);
    broadcaster.close();
    vi.runAllTimers();
    expect(chunks).toHaveLength(1);
  });
});
