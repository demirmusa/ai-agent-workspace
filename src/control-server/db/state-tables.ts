/**
 * The control state in the relational tables (schema.ts): how the store reads it at startup and writes what changed.
 * The one owner of which part of `ControlState` lives in which repository.
 *
 * A write compares nothing with a copy of the record: it keeps one digest per stored record (records.ts) and passes
 * it back to `Records.put`, which writes only the rows of the parts that changed. Records outside the marks are not
 * encoded at all, except a rotating slice of them (state-changes.ts); under the change check every record is compared.
 */
import { createHash } from 'node:crypto';
import type { ControlEvent, ControlState, Project, ProjectWorkspace, ProviderModelCatalog, CodeHostWatch, TaskMessage } from '../types.js';
import { checkingStateChanges, MissedChangeError, RECORD_COLLECTIONS, reportMissedChange, swept, SWEEP_SLICES, type DirtyRecords, type RecordCollection } from '../state-changes.js';
import { UnstorableValueError } from './mapping.js';
import type { RecordDigest, Records, StoredRecord } from './records.js';
import type { Repositories } from './repositories.js';
import type { IgnoredWorkItems } from './codecs/code-host.js';

type Keyed = { id: string } & Record<string, unknown>;
/** A stored record: its place in the collection, and the digest of its last write with the place it was written at. */
interface Stored { position: number; digest: RecordDigest; digestPosition: number }

/**
 * Top-level state values that are stored: each is a set of keyed records. A value with no rows is left out of the
 * state, as an unset value was before. They are written before the collections: the general workspace is the project
 * of its tasks.
 */
interface StoredValue<V, R> {
  records(tables: Repositories): Records<R>;
  entries(value: V | undefined): Array<[string, R]>;
  read(items: Array<StoredRecord<R>>): V;
}
const value = <V, R>(definition: StoredValue<V, R>): StoredValue<unknown, unknown> => definition as unknown as StoredValue<unknown, unknown>;
const STORED_VALUES = {
  generalWorkspace: value<Project, Project>({ records: (tables) => tables.generalWorkspace, entries: (item) => item ? [[item.id, item]] : [], read: (items) => items[0]!.value }),
  workspaces: value<ProjectWorkspace[], ProjectWorkspace>({ records: (tables) => tables.workspaces, entries: (items) => (items ?? []).map((item) => [item.id, item]), read: (items) => items.map((item) => item.value) }),
  codeHostWatch: value<Record<string, CodeHostWatch>, CodeHostWatch>({ records: (tables) => tables.codeHostWatch, entries: (items) => Object.entries(items ?? {}), read: (items) => Object.fromEntries(items.map((item) => [item.key, item.value])) }),
  ignoredWorkItems: value<Record<string, number[]>, IgnoredWorkItems>({ records: (tables) => tables.ignoredWorkItems, entries: (items) => Object.entries(items ?? {}).map(([key, numbers]) => [key, { numbers }]), read: (items) => Object.fromEntries(items.map((item) => [item.key, item.value.numbers])) }),
  providerModels: value<Record<string, ProviderModelCatalog>, ProviderModelCatalog>({ records: (tables) => tables.providerCatalogs, entries: (items) => Object.entries(items ?? {}).filter((entry): entry is [string, ProviderModelCatalog] => Boolean(entry[1])), read: (items) => Object.fromEntries(items.map((item) => [item.key, item.value])) }),
} satisfies Partial<Record<keyof ControlState, StoredValue<unknown, unknown>>>;
type StoredValueName = keyof typeof STORED_VALUES;
const STORED_VALUE_NAMES = Object.keys(STORED_VALUES) as StoredValueName[];

/** Journal entries the state holds in memory (and sends to clients); the database keeps a longer history. */
export interface JournalWindow { events: number; eventCharacters: number; messages: number }

/** What a write removed: the tasks (whose journal goes with them) and the runs and terminals (whose replays go). */
export interface Removed { tasks: string[]; runs: string[] }

export class StateTables {
  private readonly collections: Record<RecordCollection, Records<Keyed>>;
  /** Each stored record by collection and id; a value's records by value name and key. */
  private readonly known = new Map<string, Map<string, Stored>>();
  /** A fingerprint of each value as last written; a value is small and compared whole at every write. */
  private readonly fingerprints = new Map<StoredValueName, string>();
  private pass = 0;
  /** Records already reported as not storable, so a record that stays broken is reported once. */
  private readonly reported = new Set<string>();
  /** Records not written because a row they reference is gone (`<collection> <id>`). */
  readonly orphans = new Set<string>();
  /** `strict`: a record the tables cannot hold fails the write (the upgrade) instead of being reported and left out. */
  constructor(readonly tables: Repositories, private readonly options: { strict?: boolean } = {}) {
    const t = tables as unknown as Record<RecordCollection, Records<Keyed>>;
    this.collections = Object.fromEntries(RECORD_COLLECTIONS.map((name) => [name, t[name]])) as Record<RecordCollection, Records<Keyed>>;
  }

  /** The stored state without settings; with `track` it is also what the next write compares with. */
  read(window: JournalWindow, track = true): Partial<ControlState> {
    const state: Record<string, unknown> = {};
    for (const name of STORED_VALUE_NAMES) {
      const definition = STORED_VALUES[name], items = definition.records(this.tables).query();
      if (items.length) state[name] = definition.read(items);
      if (track) this.fingerprints.set(name, fingerprint(items.length ? state[name] : undefined));
    }
    for (const name of RECORD_COLLECTIONS) {
      const items = this.collections[name].query();
      state[name] = items.map((item) => item.value);
      if (track) this.known.set(name, new Map(items.map((item) => [item.key, { position: item.order, digest: this.collections[name].digestOf(item.value, { position: item.order }), digestPosition: item.order }])));
    }
    state.events = this.newest(this.tables.events.records, window.events, window.eventCharacters);
    state.messages = this.newest(this.tables.messages.records, window.messages);
    if (track) for (const name of STORED_VALUE_NAMES) this.known.set(name, new Map(STORED_VALUES[name].entries(state[name]).map(([key, item], position) => [key, { position, digest: STORED_VALUES[name].records(this.tables).digestOf(item, { key, position }), digestPosition: position }])));
    return state as Partial<ControlState>;
  }
  /** The newest journal entries, oldest first, at most `count` and (after the first) `characters` of message text. */
  private newest<T extends ControlEvent | TaskMessage>(records: Records<T>, count: number, characters = Infinity): T[] {
    const items: T[] = []; let total = 0;
    for (const { value: entry } of records.query({ descending: true, limit: count })) {
      total += 'message' in entry ? entry.message.length : 0;
      if (total > characters && items.length) break;
      items.push(entry);
    }
    return items.reverse();
  }

  /**
   * Writes the values and records that changed, inside the caller's transaction. `marks` null compares every record;
   * otherwise only new and marked records and a sweep slice are encoded. Returns what was removed.
   */
  write(state: ControlState, marks: DirtyRecords | null): Removed {
    const check = marks !== null && checkingStateChanges(), sweep = marks && !check ? this.pass = (this.pass + 1) % SWEEP_SLICES : null;
    const removed: Removed = { tasks: [], runs: [] }, source = state as unknown as Record<string, unknown>;
    for (const name of STORED_VALUE_NAMES) {
      const current = fingerprint(source[name]);
      if (this.fingerprints.get(name) === current) continue;
      const definition = STORED_VALUES[name];
      this.writeAll(name, definition.records(this.tables), definition.entries(source[name]), null, null);
      this.fingerprints.set(name, current);
    }
    for (const name of RECORD_COLLECTIONS) {
      const items = (source[name] ?? []) as Keyed[];
      const gone = this.writeAll(name, this.collections[name], items.map((item) => [item.id, item]), marks && ((item, position) => marks.has(name, item.id, item.taskId) || (sweep !== null && swept(position, sweep))), check);
      if (name === 'tasks') removed.tasks.push(...gone);
      if (name === 'runs' || name === 'terminals') removed.runs.push(...gone);
    }
    return removed;
  }
  /**
   * Writes one collection or value: records that are new or `due` (all when `due` is null) are put with the digest of
   * their last write; a record that only moved gets its new place. With `check`, every other record is compared too and
   * one that changed without a mark is reported and written. Returns the keys of the records removed.
   */
  private writeAll<T>(name: string, records: Records<T>, entries: Array<[string, T]>, due: ((item: T, position: number) => boolean) | null, check: boolean | null): string[] {
    let known = this.known.get(name);
    if (!known) this.known.set(name, known = new Map());
    const seen = new Set<string>();
    entries.forEach(([key, item], position) => {
      seen.add(key);
      const stored = known.get(key);
      if (!stored || !due || due(item, position)) this.put(name, records, key, item, position, stored);
      else if (check && !sameDigest(this.digestOf(name, records, key, item, stored.digestPosition), stored.digest)) {
        reportMissedChange(new MissedChangeError('save', name, key));
        this.put(name, records, key, item, position, stored);
      } else if (stored.position !== position) { records.move(key, position); stored.position = position; }
    });
    const gone: string[] = [];
    // Every key of `entries` is in `known` unless it could not be stored, so a key not seen is a removed record.
    for (const key of [...known.keys()]) if (!seen.has(key)) { records.delete(key); known.delete(key); gone.push(key); }
    return gone;
  }
  /** Writes the named records of a collection now, at their places: runs whose terminal stream grew, between saves. */
  writeRecords(state: ControlState, name: RecordCollection, ids: ReadonlySet<string>): void {
    const known = this.known.get(name);
    ((state as unknown as Record<string, Keyed[] | undefined>)[name] ?? []).forEach((item, position) => { if (ids.has(item.id)) this.put(name, this.collections[name], item.id, item, position, known?.get(item.id)); });
  }
  private put<T>(name: string, records: Records<T>, key: string, item: T, position: number, stored: Stored | undefined): void {
    let known = this.known.get(name);
    if (!known) this.known.set(name, known = new Map());
    // A record whose parent row is gone (its project or task was deleted) cannot be stored; the foreign key removed its rows.
    if (records.parents(item).some((parent) => !this.tables.exists(parent.table, parent.key))) { known.delete(key); this.orphans.add(`${name} ${key}`); return; }
    try { known.set(key, { position, digest: this.tables.atomic(() => records.put(item, { key, position }, stored?.digest)), digestPosition: position }); }
    catch (error) {
      if (!unstorable(error) || this.options.strict) throw error;
      // One record the tables cannot hold must not stop every other save; it stays in memory and is reported.
      known.delete(key); this.report(`${name} ${key}`, error);
    }
  }
  private digestOf<T>(name: string, records: Records<T>, key: string, item: T, position: number): RecordDigest | undefined {
    try { return records.digestOf(item, { key, position }); } catch (error) { if (unstorable(error)) { this.report(`${name} ${key}`, error); return undefined; } throw error; }
  }
  /** Appends journal entries; an entry the tables cannot hold is reported and left out. */
  append<T extends ControlEvent | TaskMessage>(records: Records<T>, entries: readonly T[]): void {
    for (const entry of entries) {
      try { this.tables.atomic(() => records.put(entry)); } catch (error) { if (unstorable(error)) this.report(`journal entry ${entry.id}`, error); else throw error; }
    }
  }
  private report(what: string, error: Error): void {
    if (this.reported.has(what)) return;
    this.reported.add(what);
    process.emitWarning(`AIWS could not store ${what}: ${error.message}`);
  }
  /** Forgets what was written: after a failed transaction, the next write puts every record again. */
  forget(): void { this.known.clear(); this.fingerprints.clear(); }
}

/** A value the codec refuses, or one a constraint of the tables refuses (a CHECK, NOT NULL or foreign key). */
const unstorable = (error: unknown): error is Error => error instanceof UnstorableValueError || ((error as { code?: unknown }).code === 'ERR_SQLITE_ERROR' && (Number((error as { errcode?: unknown }).errcode) & 0xff) === 19);
const sameDigest = (a: RecordDigest | undefined, b: RecordDigest): boolean => a !== undefined && a.length === b.length && a.every((part, index) => part === b[index]);
/** A short hash of a value's JSON text: a change detector that is not kept as text. */
const fingerprint = (item: unknown): string => item === undefined ? '' : createHash('sha1').update(JSON.stringify(item)).digest('base64');
