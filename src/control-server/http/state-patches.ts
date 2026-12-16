/**
 * Turns the compact state broadcasts of the event stream into patches: only the records and top-level values that changed
 * since the previous broadcast travel, so a busy server sends kilobytes per change instead of the whole state.
 *
 * Every client of one audience (listeners with the same access, see state-stream.ts) receives the same broadcasts in
 * order, so one baseline serves them all. A client that connects gets a full state at that moment, which may be newer
 * than the baseline; the next broadcast is then sent in full again so that no client keeps a record that appeared and
 * disappeared between two broadcasts.
 *
 * The baseline keeps each record's JSON. With the broadcast's marks (see `state-changes.ts`) only new, marked and swept
 * records are serialized again; without marks, or when they mark everything, every record is.
 */

import type { ServiceMetrics } from '../metrics.js';
import { checkingStateChanges, isRecordCollection, MissedChangeError, reportMissedChange, swept, SWEEP_SLICES, type DirtyRecords } from '../state-changes.js';

/** The journal arrives as deltas or with a full state; it is never part of a patch. */
const JOURNAL = new Set(['events', 'messages']);

export interface CollectionPatch { upsert?: unknown[]; remove?: string[]; order?: string[] }
export interface StatePatch { values?: Record<string, unknown>; collections?: Record<string, CollectionPatch> }

interface Baseline { values: Map<string, string>; records: Map<string, Map<string, string>>; orders: Map<string, string[]> }
const emptyBaseline = (): Baseline => ({ values: new Map(), records: new Map(), orders: new Map() });
const copyBaseline = (baseline: Baseline): Baseline => ({ values: new Map(baseline.values), records: new Map([...baseline.records].map(([key, records]) => [key, new Map(records)])), orders: new Map(baseline.orders) });
const sameOrder = (before: string[] | undefined, ids: string[]): boolean => before !== undefined && before.length === ids.length && before.every((id, index) => id === ids[index]);
const recordId = (record: unknown): string => String((record as { id?: unknown } | null | undefined)?.id);

/**
 * Brings the baseline up to `state` and returns what changed. With `dirty`, a record already in the baseline is serialized
 * again only when it is marked or falls in the `sweep` slice; without it, every record is.
 */
function diff(state: Record<string, unknown>, baseline: Baseline, dirty: DirtyRecords | null, sweep: number | null): StatePatch {
  const values: Record<string, unknown> = {}, collections: Record<string, CollectionPatch> = {};
  const seenValues = new Set<string>(), seenCollections = new Set<string>();
  for (const [key, value] of Object.entries(state)) {
    if (JOURNAL.has(key)) continue;
    if (isRecordCollection(key) && Array.isArray(value)) {
      seenCollections.add(key);
      let records = baseline.records.get(key); if (!records) baseline.records.set(key, records = new Map());
      const upsert: unknown[] = [], ids = new Array<string>(value.length), patch: CollectionPatch = {};
      (value as unknown[]).forEach((record, position) => {
        const id = recordId(record), before = records.get(id); ids[position] = id;
        if (before !== undefined && dirty && !dirty.has(key, id, (record as { taskId?: unknown } | null)?.taskId) && !(sweep !== null && swept(position, sweep))) return;
        const text = JSON.stringify(record);
        if (before !== text) { upsert.push(record); records.set(id, text); }
      });
      if (upsert.length) patch.upsert = upsert;
      if (records.size !== ids.length) {
        const current = new Set(ids), remove = [...records.keys()].filter((id) => !current.has(id));
        for (const id of remove) records.delete(id);
        if (remove.length) patch.remove = remove;
      }
      if (!sameOrder(baseline.orders.get(key), ids)) patch.order = ids;
      baseline.orders.set(key, ids);
      if (patch.upsert || patch.remove || patch.order) collections[key] = patch;
      continue;
    }
    const text = JSON.stringify(value) ?? 'undefined';
    seenValues.add(key);
    if (baseline.values.get(key) !== text) { values[key] = value; baseline.values.set(key, text); }
  }
  // A key the state no longer has is sent as null, as a full state without it would leave the client's copy behind.
  for (const key of [...baseline.values.keys()]) if (!seenValues.has(key)) { values[key] = null; baseline.values.delete(key); }
  for (const key of [...baseline.records.keys()]) if (!seenCollections.has(key)) { collections[key] = { order: [] }; baseline.records.delete(key); baseline.orders.delete(key); }
  const patch: StatePatch = {};
  if (Object.keys(values).length) patch.values = values;
  if (Object.keys(collections).length) patch.collections = collections;
  return patch;
}

export class StatePatches {
  private baseline: Baseline | null = null;
  private pass = 0;
  constructor(private readonly metrics?: ServiceMetrics) {}

  /** Forgets the baseline: the next broadcast goes out in full. */
  reset(): void { this.baseline = null; }

  /**
   * The message for one broadcast: `{ state }` in full (the first one, after a reset, and whenever the state carries the
   * journal), otherwise `{ patch }` with what changed since the previous broadcast. `dirty` holds the records marked since
   * the previous broadcast; without it every record is compared.
   */
  next(state: Record<string, unknown>, dirty?: DirtyRecords): { state: Record<string, unknown> } | { patch: StatePatch } {
    const started = performance.now();
    try { return this.build(state, dirty); } finally { this.metrics?.statePatches.record(performance.now() - started); }
  }

  private build(state: Record<string, unknown>, dirty: DirtyRecords | undefined): { state: Record<string, unknown> } | { patch: StatePatch } {
    const first = !this.baseline, baseline = this.baseline ??= emptyBaseline();
    let patch: StatePatch;
    if (first || !dirty || dirty.all) patch = diff(state, baseline, null, null);
    else if (checkingStateChanges()) {
      // Both ways from the same baseline: the full result is used, and a record only it sends was changed without a mark.
      const full = copyBaseline(baseline);
      patch = diff(state, full, null, null);
      const marked = diff(state, baseline, dirty, null);
      this.baseline = full;
      if (JSON.stringify(marked) !== JSON.stringify(patch)) {
        for (const [key, collection] of Object.entries(patch.collections ?? {})) {
          const found = new Set((marked.collections?.[key]?.upsert ?? []).map(recordId));
          for (const record of collection.upsert ?? []) if (!found.has(recordId(record))) reportMissedChange(new MissedChangeError('broadcast', key, recordId(record)));
        }
      }
    } else {
      this.pass = (this.pass + 1) % SWEEP_SLICES;
      patch = diff(state, baseline, dirty, this.pass);
    }
    if (first || 'events' in state || 'messages' in state) return { state };
    return { patch };
  }
}
