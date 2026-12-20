/**
 * The control state in the relational tables (schema.ts): how the store reads it at startup and writes what changed.
 * The one owner of which part of `ControlState` lives in which repository. The journals are not part of the state:
 * store-journal.ts writes and reads them.
 *
 * A write compares nothing with a copy of the record: it keeps one digest per stored record (records.ts), taken from
 * the rows as they were read or last written, and passes it back to `Records.put`, which writes only the rows of the
 * parts that changed. Records outside the marks are not encoded at all, except a rotating slice of them
 * (state-changes.ts); under the change check every record is compared.
 *
 * The work collections (tasks, runs, questions; `WORK_COLLECTIONS`) are not held whole in memory: the state holds the
 * working set (work-records.ts), `read` takes the ids to start with, `load` reads more records on demand and `evict`
 * forgets one that left memory. A record missing from the state is not deleted: only `remove` deletes one
 * (work-records.ts `removeTasks`), and a record that left the state without `evict` or `remove` is reported. Each keeps
 * the place it was stored at, and a new one is stored after the last; their places never come from the order of the
 * state arrays.
 * The other collections are held whole, so a record missing from the state is deleted and the array order is their
 * place (projects are reordered that way).
 *
 * Nothing is skipped: each record is written on its own savepoint, so one the tables refuse (a value the mapping cannot
 * hold) is undone alone and listed in `refused`; the others are written, and the refused one is written again with
 * every write until it is stored. Its last stored version stays in the database meanwhile, and the in-memory record
 * keeps the change. Values are checked where they enter the service, so that does not happen.
 */
import { createHash } from 'node:crypto';
import type { ControlState, Project, ProjectWorkspace, ProviderModelCatalog, CodeHostWatch } from '../types.js';
import { checkingStateChanges, MissedChangeError, RECORD_COLLECTIONS, reportMissedChange, swept, SWEEP_SLICES, type DirtyRecords, type RecordCollection } from '../state-changes.js';
import type { RecordDigest, Records, StoredRecord } from './records.js';
import type { Repositories } from './repositories.js';
import type { IgnoredWorkItems } from './codecs/code-host.js';
import { batches } from './work-queries.js';

type Keyed = { id: string } & Record<string, unknown>;
/**
 * A stored record: its place in the collection, and the digest of its last write with the place it was written at. The
 * digest is gone after a failed transaction (`forget`): the record is written whole again, at the same place.
 */
interface Stored { position: number; digest: RecordDigest | undefined; digestPosition: number }
/** The collections whose records are deleted only explicitly and keep their stored places (see above). */
export const WORK_COLLECTIONS: ReadonlySet<RecordCollection> = new Set<RecordCollection>(['tasks', 'runs', 'questions']);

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
export const STORED_VALUE_NAMES: readonly StoredValueName[] = Object.keys(STORED_VALUES) as StoredValueName[];

/** What a write removed: the runs and terminals, whose replays go with them. */
export interface Removed { runs: Set<string> }

export class StateTables {
  readonly collections: Readonly<Record<RecordCollection, Records<Keyed>>>;
  /** Each stored record by collection and id; a value's records by value name and key. */
  private readonly known = new Map<string, Map<string, Stored>>();
  /** What the rows of a work record that left memory held, while work-records.ts still holds it (`compare`, `release`). */
  private readonly away = new Map<string, Stored>();
  /** A fingerprint of each value as last written; a value is small and compared whole at every write. */
  private readonly fingerprints = new Map<StoredValueName, string>();
  private pass = 0;
  /** The place the next new record of a work collection is stored at: after the last stored one. */
  private readonly next = new Map<RecordCollection, number>();
  /** Work records removed (`remove`) and not yet deleted by a committed write. */
  private readonly removals = new Map<RecordCollection, Set<string>>();
  /** The removals the current write deleted; dropped once it commits (`committed`), kept for the next write if it fails. */
  private removing: Array<[RecordCollection, string]> = [];
  /** Records of the whole-held collections the current write deleted; known again if it fails, so the next write deletes them. */
  private dropped: Array<[string, string, Stored]> = [];
  /** Records not written because a row they reference is gone (`<collection> <id>`). */
  readonly orphans = new Set<string>();
  /** Records the tables refused (`<collection> <id>`), with the error; each write tries them again. */
  readonly refused = new Map<string, Error>();
  constructor(readonly tables: Repositories) {
    const t = tables as unknown as Record<RecordCollection, Records<Keyed>>;
    this.collections = Object.fromEntries(RECORD_COLLECTIONS.map((name) => [name, t[name]])) as Record<RecordCollection, Records<Keyed>>;
  }

  /**
   * The stored state without settings and journals; with `track` it is also what the next write compares with. `work`
   * names the tasks, runs and questions to read (the working set); without it every one is read.
   */
  read(track = true, work?: Partial<Record<RecordCollection, readonly string[]>>): Partial<ControlState> {
    const state: Record<string, unknown> = {};
    if (track) this.away.clear();
    for (const name of STORED_VALUE_NAMES) {
      const definition = STORED_VALUES[name], items = definition.records(this.tables).query({}, { digests: track });
      if (items.length) state[name] = definition.read(items);
      if (track) { this.fingerprints.set(name, fingerprint(items.length ? state[name] : undefined)); this.known.set(name, new Map(items.map((item) => [item.key, stored(item)]))); }
    }
    for (const name of RECORD_COLLECTIONS) {
      const ids = WORK_COLLECTIONS.has(name) ? work?.[name] : undefined, items = ids ? this.stored(name, ids, track) : this.collections[name].query({}, { digests: track });
      state[name] = items.map((item) => item.value);
      if (track) this.known.set(name, new Map(items.map((item) => [item.key, stored(item)])));
      if (track && WORK_COLLECTIONS.has(name)) this.next.set(name, this.collections[name].maxPosition() + 1);
    }
    return state as Partial<ControlState>;
  }
  /** Stored records of a collection by id, in collection order; read in batches, so a long list stays under SQLite's limit of parameters. */
  private stored(name: RecordCollection, ids: readonly string[], digests: boolean): Array<StoredRecord<Keyed>> {
    const records = this.collections[name];
    const items = batches(ids, (batch) => records.query({ where: `${records.aggregate.keyColumn} IN (${batch.map(() => '?').join(', ')})`, params: [...batch] }, { digests }));
    return items.sort((a, b) => a.order - b.order);
  }
  /**
   * Reads stored work records that are not in memory, in collection order: the next writes compare them with their rows.
   * A record removed and not deleted yet, or already in memory, is left out.
   */
  load(name: RecordCollection, ids: readonly string[]): Keyed[] {
    let known = this.known.get(name);
    if (!known) this.known.set(name, known = new Map());
    const removals = this.removals.get(name), wanted = [...new Set(ids)].filter((id) => !known.has(id) && !removals?.has(id));
    if (!wanted.length) return [];
    const items = this.stored(name, wanted, true);
    for (const item of items) { known.set(item.key, stored(item)); this.away.delete(`${name} ${item.key}`); }
    return items.map((item) => item.value);
  }
  /** A work record left memory (work-records.ts eviction): it is read again when needed. */
  evict(name: RecordCollection, id: string): void {
    const known = this.known.get(name), entry = known?.get(id);
    if (entry) this.away.set(`${name} ${id}`, entry);
    known?.delete(id);
    this.refused.delete(`${name} ${id}`); this.orphans.delete(`${name} ${id}`);
  }
  /** A record that left memory is no longer held anywhere: nothing compares it again. */
  release(name: RecordCollection, id: string): void { this.away.delete(`${name} ${id}`); }
  /** Where a record in memory is stored; undefined for one not stored yet. */
  position(name: RecordCollection, id: string): number | undefined { return this.known.get(name)?.get(id)?.position; }
  /** Whether a work record is removed and not deleted yet. */
  removed(name: RecordCollection, id: string): boolean { return Boolean(this.removals.get(name)?.has(id)); }
  removedIds(name: RecordCollection): Iterable<string> { return this.removals.get(name) ?? []; }
  /**
   * Whether a record in memory is what its rows hold: 'same', 'changed' (an edit the writes have not stored), or
   * 'unknown' when no write since a failed transaction compared it. A record that left memory compares with what its rows
   * held when it left.
   */
  compare(name: RecordCollection, item: Keyed): 'same' | 'changed' | 'unknown' {
    const known = this.known.get(name)?.get(item.id) ?? this.away.get(`${name} ${item.id}`);
    if (!known?.digest) return 'unknown';
    return this.digestOf(this.collections[name], item.id, item, known.digestPosition) === known.digest ? 'same' : 'changed';
  }

  /**
   * Writes the values and records that changed, inside the caller's transaction. `marks` null compares every record;
   * otherwise only new and marked records and a sweep slice are encoded. Returns what was removed.
   */
  write(state: ControlState, marks: DirtyRecords | null): Removed {
    const check = marks !== null && checkingStateChanges(), sweep = marks && !check ? this.pass = (this.pass + 1) % SWEEP_SLICES : null;
    const removed: Removed = { runs: new Set() }, source = state as unknown as Record<string, unknown>;
    for (const name of STORED_VALUE_NAMES) {
      const current = fingerprint(source[name]);
      if (this.fingerprints.get(name) === current) continue;
      const definition = STORED_VALUES[name];
      this.writeAll(name, definition.records(this.tables), definition.entries(source[name]), null, null);
      // A value with a refused entry is written again next time.
      if (![...this.refused.keys()].some((key) => key.startsWith(`${name} `))) this.fingerprints.set(name, current);
    }
    for (const name of RECORD_COLLECTIONS) {
      const items = (source[name] ?? []) as Keyed[], work = WORK_COLLECTIONS.has(name);
      if (work) this.deleteRemoved(name, removed.runs);
      const gone = this.writeAll(name, this.collections[name], items.map((item) => [item.id, item]), marks && ((item, position) => marks.has(name, item.id, item.taskId) || this.refused.has(`${name} ${item.id}`) || (sweep !== null && swept(position, sweep))), check, work);
      if (name === 'terminals') for (const id of gone) removed.runs.add(id);
    }
    return removed;
  }
  /**
   * Deletes work records with the next write (a task's foreign key takes its runs' and questions' rows along; name them
   * too, so that their replays go). A removal survives a failed write and is done again with the next one.
   */
  remove(name: RecordCollection, ids: Iterable<string>): void {
    if (!WORK_COLLECTIONS.has(name)) throw new Error(`${name} records are deleted by leaving the state.`);
    let removals = this.removals.get(name);
    if (!removals) this.removals.set(name, removals = new Set());
    for (const id of ids) { removals.add(id); this.away.delete(`${name} ${id}`); this.refused.delete(`${name} ${id}`); this.orphans.delete(`${name} ${id}`); }
  }
  /** After the write's transaction committed: its deletions are done. */
  committed(): void {
    for (const [name, key] of this.removing) this.removals.get(name)?.delete(key);
    this.removing = []; this.dropped = [];
  }
  private deleteRemoved(name: RecordCollection, runs: Set<string>): void {
    const removals = this.removals.get(name), known = this.known.get(name);
    for (const key of removals ?? []) {
      this.collections[name].delete(key); known?.delete(key); this.removing.push([name, key]);
      if (name === 'runs') runs.add(key);
    }
  }
  /**
   * Writes one collection or value: records that are new or `due` (all when `due` is null) are put with the digest of
   * their last write; a record that only moved gets its new place. With `check`, every other record is compared too and
   * one that changed without a mark is reported and written. Returns the keys of the records removed.
   */
  private writeAll<T>(name: string, records: Records<T>, entries: Array<[string, T]>, due: ((item: T, position: number) => boolean) | null, check: boolean | null, work = false): string[] {
    let known = this.known.get(name);
    if (!known) this.known.set(name, known = new Map());
    const seen = new Set<string>();
    entries.forEach(([key, item], index) => {
      seen.add(key);
      const stored = known.get(key), position = work ? this.placeOf(name as RecordCollection, stored) : index;
      if (!stored?.digest || !due || due(item, index)) this.put(name, records, key, item, position, stored);
      else if (check && this.digestOf(records, key, item, stored.digestPosition) !== stored.digest) {
        reportMissedChange(new MissedChangeError('save', name, key));
        this.put(name, records, key, item, position, stored);
      } else if (stored.position !== position) { records.move(key, position); stored.position = position; }
    });
    const gone: string[] = [];
    for (const key of [...this.refused.keys()]) if (key.startsWith(`${name} `) && !seen.has(key.slice(name.length + 1)) && !work) this.refused.delete(key);
    if (work) {
      // Under the change check, a stored work record that left the state without `evict` or `remove` is a deletion nobody
      // asked for: reported once, and its rows stay.
      if (checkingStateChanges()) for (const key of [...known.keys()]) if (!seen.has(key)) { known.delete(key); reportMissedChange(new MissedChangeError('save', name, key)); }
      return gone;
    }
    // Every key of `entries` is in `known` unless its parent row is gone, so a key not seen is a removed record.
    for (const [key, stored] of [...known]) if (!seen.has(key)) { records.delete(key); known.delete(key); this.dropped.push([name, key, stored]); gone.push(key); }
    return gone;
  }
  /** A work record's place: where it is stored, or after the last stored one for a new record. */
  private placeOf(name: RecordCollection, stored: Stored | undefined): number {
    if (stored) return stored.position;
    const position = this.next.get(name) ?? this.collections[name].maxPosition() + 1;
    this.next.set(name, position + 1);
    return position;
  }
  /** Writes the named records of a collection now, at their places: runs whose terminal stream grew, between saves. */
  writeRecords(state: ControlState, name: RecordCollection, ids: Pick<ReadonlySet<string>, 'has'>): void {
    const known = this.known.get(name), work = WORK_COLLECTIONS.has(name);
    ((state as unknown as Record<string, Keyed[] | undefined>)[name] ?? []).forEach((item, index) => {
      if (!ids.has(item.id)) return;
      const stored = known?.get(item.id);
      this.put(name, this.collections[name], item.id, item, work ? this.placeOf(name, stored) : index, stored);
    });
  }
  /** The parent check also applies to the first import into empty tables. */
  missingParent<T>(records: Records<T>, item: T): boolean {
    return records.parents(item).some((parent) => !this.tables.exists(parent.table, parent.key));
  }
  private put<T>(name: string, records: Records<T>, key: string, item: T, position: number, stored: Stored | undefined): void {
    let known = this.known.get(name);
    if (!known) this.known.set(name, known = new Map());
    // A record whose parent row is gone (its project or task was deleted) cannot be stored; the foreign key removed its rows.
    const what = `${name} ${key}`;
    if (this.missingParent(records, item)) { known.delete(key); this.orphans.add(what); this.refused.delete(what); return; }
    let digest: RecordDigest | undefined;
    const error = this.tables.isolated(() => { digest = records.put(item, { key, position }, stored?.digest); });
    if (error) { this.refused.set(what, error); return; }
    this.refused.delete(what);
    known.set(key, { position, digest: digest!, digestPosition: position });
  }
  /** The digest a record would be written with; a record the mapping cannot hold has none, so it is written (and refused). */
  private digestOf<T>(records: Records<T>, key: string, item: T, position: number): RecordDigest | undefined {
    try { return records.digestOf(item, { key, position }); } catch { return undefined; }
  }
  /**
   * Forgets what was written: after a failed transaction, the next write puts every record again. Places are kept, so a
   * work record is written again where it was; removals not committed are done again.
   */
  forget(): void {
    for (const known of this.known.values()) for (const stored of known.values()) stored.digest = undefined;
    for (const [name, key, stored] of this.dropped) { stored.digest = undefined; this.known.get(name)?.set(key, stored); }
    this.fingerprints.clear(); this.removing = []; this.dropped = [];
  }
}
/** What is known of a record read from the tables: its place, and the digest of the rows it was decoded from. */
const stored = (item: StoredRecord<unknown>): Stored => ({ position: item.order, digest: item.digest!, digestPosition: item.order });
/** A short hash of a value's JSON text: a change detector that is not kept as text. */
const fingerprint = (item: unknown): string => item === undefined ? '' : createHash('sha1').update(JSON.stringify(item)).digest('base64');
