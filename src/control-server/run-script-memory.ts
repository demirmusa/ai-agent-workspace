import { join } from 'node:path';
import { SecretBox } from '../shared/core/secret-box.js';
import { ControlError } from './types.js';
import type { Sealer } from './db/service-tables.js';
import type { ControlStore } from './store.js';

const MAX_HISTORY = 5, MAX_BYTES = 100_000;
/** Project and script IDs as the settings create them; anything else would grow the database with arbitrary keys. */
const ID = /^[A-Za-z0-9_.:-]{1,200}$/;
/** One remembered set of parameters: the argument line, or the values of named parameters. */
export type RunScriptEntry = string | Record<string, string | boolean>;
export const isRunScriptEntry = (item: unknown): item is RunScriptEntry => typeof item === 'string'
  || (item !== null && typeof item === 'object' && !Array.isArray(item) && Object.values(item).every((value) => typeof value === 'string' || typeof value === 'boolean'));

/** Seals and opens remembered parameters with the key of a control data directory; every value is sealed on its own. */
export function runScriptSealer(directory: string): Sealer {
  const box = SecretBox.fromKeyFile(join(directory, 'run-script-args.key'));
  return { seal: (text) => box.seal(text), open: (sealed) => box.open(sealed) };
}

/** Last run-script parameters per script, encrypted (AES-256-GCM) in the control database so they survive restarts and browser changes. */
export class RunScriptMemory {
  private readonly sealer: Sealer;
  constructor(private readonly store: ControlStore) { this.sealer = runScriptSealer(store.directory); }

  history(projectId: string, scriptId: string): RunScriptEntry[] {
    this.check(projectId, scriptId);
    try { return this.clean(this.store.read((tables) => tables.runScriptHistory.read(projectId, scriptId, this.sealer)) ?? []); } catch { return []; }
  }

  save(projectId: string, scriptId: string, history: unknown): RunScriptEntry[] {
    const entries = this.clean(history);
    if (JSON.stringify(entries).length > MAX_BYTES) throw new ControlError('Script parameters are too large.');
    this.check(projectId, scriptId);
    // An empty history removes the script's entries.
    this.store.update((tables) => tables.runScriptHistory.write(projectId, scriptId, entries, this.sealer));
    return entries;
  }

  private check(projectId: string, scriptId: string): void {
    if (!ID.test(projectId) || !ID.test(scriptId)) throw new ControlError('Invalid run script.', 404);
  }

  private clean(value: unknown): RunScriptEntry[] {
    if (!Array.isArray(value)) throw new ControlError('Script parameter history must be a list.');
    const seen = new Set<string>();
    return value.filter((item): item is RunScriptEntry => {
      if (!isRunScriptEntry(item)) return false;
      const key = JSON.stringify(typeof item === 'string' ? item : Object.entries(item).sort(([a], [b]) => a.localeCompare(b)));
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).slice(0, MAX_HISTORY);
  }
}
