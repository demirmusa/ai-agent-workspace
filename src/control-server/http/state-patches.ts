/**
 * Turns the compact state broadcasts of the event stream into patches: only the records and top-level values that changed
 * since the previous broadcast travel, so a busy server sends kilobytes per change instead of the whole state.
 *
 * Which records changed comes from the database (db/change-capture.ts): every record a commit wrote, plus the records
 * whose view changed without a write (a running run's active time, a task's journal summary). Nothing keeps a copy of
 * the records to compare with. A changed record the audience may see travels in `upsert`; one that is gone, or that
 * the audience may no longer see, travels in `remove` (a client ignores an id it does not hold). Clients keep their
 * records in arrival order and append new ones, as the service does; only the small catalogs, which users reorder,
 * carry their `order` when a record of theirs moved. Top-level values are small and compared with the text each
 * audience was last sent. A listener whose access changes is disconnected (state-stream.ts) and gets a full state, so a
 * record that becomes visible to an audience without being written cannot be missed.
 */

import type { ServiceMetrics } from '../metrics.js';
import { isRecordCollection } from '../state-changes.js';
import { ORDERED_KINDS, type BroadcastChanges, type CapturedKind } from '../db/change-capture.js';

/** The journal arrives as deltas or with a full state; it is never part of a patch. */
const JOURNAL = new Set(['events', 'messages']);

export interface CollectionPatch { upsert?: unknown[]; remove?: string[]; order?: string[] }
export interface StatePatch { values?: Record<string, unknown>; collections?: Record<string, CollectionPatch> }

const recordId = (record: unknown): string => String((record as { id?: unknown } | null | undefined)?.id);

export class StatePatches {
  /** The text of each top-level value as last sent; null until the first broadcast went out in full. */
  private values: Map<string, string> | null = null;
  constructor(private readonly metrics?: ServiceMetrics) {}

  /**
   * The message for one broadcast: `{ state }` in full (the first one, and whenever the state carries the journal),
   * otherwise `{ patch }` with what changed since the previous broadcast.
   */
  next(state: Record<string, unknown>, changes: BroadcastChanges): { state: Record<string, unknown> } | { patch: StatePatch } {
    const started = performance.now();
    try {
      const first = !this.values, patch = this.diff(state, changes);
      return first || 'events' in state || 'messages' in state ? { state } : { patch };
    } finally { this.metrics?.statePatches.record(performance.now() - started); }
  }

  private diff(state: Record<string, unknown>, changes: BroadcastChanges): StatePatch {
    const sent = this.values ??= new Map(), values: Record<string, unknown> = {}, collections: Record<string, CollectionPatch> = {};
    const seen = new Set<string>();
    for (const [key, value] of Object.entries(state)) {
      if (JOURNAL.has(key)) continue;
      if (isRecordCollection(key) && Array.isArray(value)) {
        const patch = collection(key, value as unknown[], changes);
        if (patch) collections[key] = patch;
        continue;
      }
      const text = JSON.stringify(value) ?? 'undefined';
      seen.add(key);
      if (sent.get(key) !== text) { values[key] = value; sent.set(key, text); }
    }
    // A key the state no longer has is sent as null, as a full state without it would leave the client's copy behind.
    for (const key of [...sent.keys()]) if (!seen.has(key)) { values[key] = null; sent.delete(key); }
    const patch: StatePatch = {};
    if (Object.keys(values).length) patch.values = values;
    if (Object.keys(collections).length) patch.collections = collections;
    return patch;
  }
}

/** The patch of one collection: its changed records the audience sees, and the rest of the changed ids as removed. */
function collection(kind: CapturedKind, records: unknown[], changes: BroadcastChanges): CollectionPatch | null {
  const captured = changes.captured.of(kind), refreshed = changes.refreshed.get(kind);
  if (!captured.size && !refreshed?.size) return null;
  const byId = new Map(records.map((record) => [recordId(record), record]));
  const upsert: unknown[] = [], remove: string[] = [];
  for (const id of new Set([...captured.keys(), ...(refreshed ?? [])])) {
    const record = byId.get(id);
    if (record !== undefined) upsert.push(record); else if (captured.has(id)) remove.push(id);
  }
  const patch: CollectionPatch = {};
  if (upsert.length) patch.upsert = upsert;
  if (remove.length) patch.remove = remove;
  if (ORDERED_KINDS.has(kind) && [...captured.values()].some((change) => change.moved)) patch.order = [...byId.keys()];
  return patch.upsert || patch.remove || patch.order ? patch : null;
}
