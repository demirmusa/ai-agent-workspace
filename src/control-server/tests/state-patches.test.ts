import { describe, expect, it } from 'vitest';
import { StatePatches } from '../http/state-patches.js';
import { CapturedChanges, type BroadcastChanges, type CapturedChange, type CapturedKind } from '../db/change-capture.js';

describe('state patches', () => {
  const task = (id: string, title = id) => ({ id, title });
  const changes = (captured: Array<[CapturedKind, string, CapturedChange['op'], boolean?]> = [], refreshed: Array<[CapturedKind, string]> = []): BroadcastChanges => {
    const value = new CapturedChanges();
    for (const [kind, id, op, moved] of captured) value.add(kind, id, { op, ...(moved ? { moved } : {}) });
    const sets = new Map<CapturedKind, Set<string>>();
    for (const [kind, id] of refreshed) { const set = sets.get(kind) ?? new Set(); set.add(id); sets.set(kind, set); }
    return { captured: value, refreshed: sets };
  };

  it('sends the first state in full, then the captured records, removals and changed values', () => {
    const patches = new StatePatches();
    expect(patches.next({ tasks: [task('a'), task('b')], settings: { x: 1 } }, changes())).toEqual({ state: { tasks: [task('a'), task('b')], settings: { x: 1 } } });
    expect(patches.next({ tasks: [task('a'), task('b')], settings: { x: 1 } }, changes())).toEqual({ patch: {} });
    expect(patches.next({ tasks: [task('a', 'renamed'), task('b')], settings: { x: 2 } }, changes([['tasks', 'a', 'update']]))).toEqual({ patch: { values: { settings: { x: 2 } }, collections: { tasks: { upsert: [task('a', 'renamed')] } } } });
    // A captured id the audience does not see (deleted, or filtered out of its state) is removed; tasks carry no order.
    expect(patches.next({ tasks: [task('a', 'renamed'), task('c')] }, changes([['tasks', 'c', 'insert'], ['tasks', 'b', 'delete'], ['tasks', 'hidden', 'update', true]])))
      .toEqual({ patch: { values: { settings: null }, collections: { tasks: { upsert: [task('c')], remove: ['b', 'hidden'], created: ['c'] } } } });
  });

  it('sends refreshed records without a write, and the order of a catalog whose records moved', () => {
    const patches = new StatePatches();
    patches.next({ runs: [task('r1')], projects: [task('p1'), task('p2')] }, changes());
    expect(patches.next({ runs: [task('r1')], projects: [task('p2'), task('p1')] }, changes([['projects', 'p1', 'update', true], ['projects', 'p2', 'update', true]], [['runs', 'r1'], ['runs', 'gone']])))
      .toEqual({ patch: { collections: { runs: { upsert: [task('r1')] }, projects: { upsert: [task('p1'), task('p2')], order: ['p2', 'p1'] } } } });
  });

  it('sends a state carrying the journal in full', () => {
    const patches = new StatePatches();
    patches.next({ tasks: [task('a')] }, changes());
    expect(patches.next({ tasks: [task('a')], events: [] }, changes())).toHaveProperty('state');
    expect(patches.next({ tasks: [task('a')] }, changes())).toEqual({ patch: {} });
  });
  it('keeps full states live and sends changed historical records separately from the first broadcast', () => {
    const patches = new StatePatches();
    expect(patches.next({ tasks: [task('a')] }, changes([['tasks', 'old', 'update']]), { tasks: [task('old')] }))
      .toEqual({ state: { tasks: [task('a')] }, records: { tasks: { upsert: [task('old')] } } });
    // 'done' left the live state (outside), 'b' was deleted, 'c' created: a client that keeps loaded records drops 'b'.
    expect(patches.next({ tasks: [task('a'), task('c')], events: [] }, changes([['tasks', 'b', 'delete'], ['tasks', 'c', 'insert'], ['tasks', 'done', 'update']]), { tasks: [task('done')] }))
      .toEqual({ state: { tasks: [task('a'), task('c')], events: [] }, records: { tasks: { upsert: [task('done')], remove: ['b'], created: ['c'] } } });
    expect(patches.next({ tasks: [task('a')] }, changes([['tasks', 'done', 'update']]), { tasks: [task('done', 'again')] }))
      .toEqual({ patch: { collections: { tasks: { upsert: [task('done', 'again')], outside: ['done'] } } } });
  });
});
