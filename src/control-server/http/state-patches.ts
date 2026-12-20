/**
 * Turns the compact state broadcasts of the event stream into patches: only the records and top-level values that changed
 * since the previous broadcast travel, so a busy server sends kilobytes per change instead of the whole state.
 *
 * Which records changed comes from the database (db/change-capture.ts): every record a commit wrote, plus the records
 * whose view changed without a write (a running run's active time, a task's journal summary). The state holds the live
 * tasks, runs and questions only (service/state-view.ts); a changed one outside them travels in `upsert` too, so a
 * client that loaded it (a page of done tasks) keeps it current, and one that did not may ignore it. Nothing keeps a copy of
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

/** `created`: the ids in `upsert` that were inserted since the previous broadcast (a new task, not one the client never held). */
/** `outside`: the ids in `upsert` that are not part of the live state; a client that does not hold one may ignore it. */
export interface CollectionPatch { upsert?: unknown[]; remove?: string[]; order?: string[]; created?: string[]; outside?: string[] }
export interface StatePatch { values?: Record<string, unknown>; collections?: Record<string, CollectionPatch> }

const recordId = (record: unknown): string => String((record as { id?: unknown } | null | undefined)?.id);

export class StatePatches {
  /** The text of each top-level value as last sent; null until the first broadcast went out in full. */
  private values: Map<string, string> | null = null;
  constructor(private readonly metrics?: ServiceMetrics) {}

  /**
   * The message for one broadcast: `{ state }` in full (the first one, and whenever the state carries the journal),
   * otherwise `{ patch }` with what changed since the previous broadcast. A full state after the first holds the live
   * records only, so it says which records went away and which were just created (`records`, the `remove` and
   * `created` of each collection's patch): a client that keeps records it loaded drops the removed ones.
   */
  next(state: Record<string, unknown>, changes: BroadcastChanges, outside: Record<string, unknown> = {}): { state: Record<string, unknown>; records?: Record<string, Pick<CollectionPatch, 'remove' | 'created'>> } | { patch: StatePatch } {
    const started = performance.now();
    try {
      const first = !this.values, patch = this.diff(state, changes, outside);
      if (!first && !('events' in state) && !('messages' in state)) return { patch };
      const records = Object.fromEntries(Object.entries(patch.collections ?? {}).map(([kind, { remove, created }]) => [kind, { ...(remove ? { remove } : {}), ...(created ? { created } : {}) }]).filter(([, value]) => Object.keys(value as object).length));
      return { state: withOutside(state, outside), ...(!first && Object.keys(records).length ? { records } : {}) };
    } finally { this.metrics?.statePatches.record(performance.now() - started); }
  }

  private diff(state: Record<string, unknown>, changes: BroadcastChanges, outside: Record<string, unknown>): StatePatch {
    const sent = this.values ??= new Map(), values: Record<string, unknown> = {}, collections: Record<string, CollectionPatch> = {};
    const seen = new Set<string>();
    for (const [key, value] of Object.entries(state)) {
      if (JOURNAL.has(key)) continue;
      if (isRecordCollection(key) && Array.isArray(value)) {
        const patch = collection(key, value as unknown[], changes, Array.isArray(outside[key]) ? outside[key] as unknown[] : []);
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
function collection(kind: CapturedKind, records: unknown[], changes: BroadcastChanges, outside: unknown[]): CollectionPatch | null {
  const captured = changes.captured.of(kind), refreshed = changes.refreshed.get(kind);
  if (!captured.size && !refreshed?.size) return null;
  const byId = new Map(records.map((record) => [recordId(record), record]));
  // Changed records outside the live state (a task that was just done) travel as well; they take no part in `order`.
  const changedOutside = new Map(outside.map((record) => [recordId(record), record]));
  const upsert: unknown[] = [], remove: string[] = [], created: string[] = [], outsideIds: string[] = [];
  for (const id of new Set([...captured.keys(), ...(refreshed ?? [])])) {
    const live = byId.get(id), record = live ?? changedOutside.get(id);
    if (record !== undefined) { upsert.push(record); if (live === undefined) outsideIds.push(id); if (captured.get(id)?.created) created.push(id); } else if (captured.has(id)) remove.push(id);
  }
  const patch: CollectionPatch = {};
  if (upsert.length) patch.upsert = upsert;
  if (created.length) patch.created = created;
  if (outsideIds.length) patch.outside = outsideIds;
  if (remove.length) patch.remove = remove;
  if (ORDERED_KINDS.has(kind) && [...captured.values()].some((change) => change.moved)) patch.order = [...byId.keys()];
  return patch.upsert || patch.remove || patch.order ? patch : null;
}

/**
 * A full state with the changed records outside the live state appended to their collections: a client that keeps the
 * records it loaded receives their changes with a full state as with a patch.
 */
function withOutside(state: Record<string, unknown>, outside: Record<string, unknown>): Record<string, unknown> {
  const extra = Object.entries(outside).filter(([key, value]) => isRecordCollection(key) && Array.isArray(value) && value.length && Array.isArray(state[key]));
  if (!extra.length) return state;
  const result = { ...state };
  for (const [key, value] of extra) { const ids = new Set((state[key] as unknown[]).map(recordId)); result[key] = [...state[key] as unknown[], ...(value as unknown[]).filter((record) => !ids.has(recordId(record)))]; }
  return result;
}
