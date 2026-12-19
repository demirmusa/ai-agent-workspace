import { join } from 'node:path';
import { SecretBox } from '../shared/core/secret-box.js';
import { ControlError } from './types.js';
import type { ControlStore } from './store.js';

const MAX_HISTORY = 5, MAX_BYTES = 100_000;
/** Project and script IDs as the settings create them; anything else would grow the database with arbitrary keys. */
const ID = /^[A-Za-z0-9_.:-]{1,200}$/;
/** One remembered set of parameters: the argument line, or the values of named parameters. */
export type RunScriptEntry = string | Record<string, string | boolean>;

/** Last run-script parameters per script, encrypted (AES-256-GCM) in the control database so they survive restarts and browser changes. */
export class RunScriptMemory {
  private readonly box: SecretBox;
  constructor(private readonly store: ControlStore) { this.box = SecretBox.fromKeyFile(join(store.directory, 'run-script-args.key')); }

  history(projectId: string, scriptId: string): RunScriptEntry[] {
    const stored = this.store.getMeta(this.metaKey(projectId, scriptId));
    if (!stored) return [];
    try { return this.clean(JSON.parse(this.box.open(stored))); } catch { return []; }
  }

  save(projectId: string, scriptId: string, history: unknown): RunScriptEntry[] {
    const entries = this.clean(history);
    if (JSON.stringify(entries).length > MAX_BYTES) throw new ControlError('Script parameters are too large.');
    if (entries.length) this.store.setMeta(this.metaKey(projectId, scriptId), this.box.seal(JSON.stringify(entries)));
    else this.store.deleteMeta(this.metaKey(projectId, scriptId));
    return entries;
  }

  private metaKey(projectId: string, scriptId: string): string {
    if (!ID.test(projectId) || !ID.test(scriptId)) throw new ControlError('Invalid run script.', 404);
    return `run-script-args.${projectId}.${scriptId}`;
  }

  private clean(value: unknown): RunScriptEntry[] {
    if (!Array.isArray(value)) throw new ControlError('Script parameter history must be a list.');
    const seen = new Set<string>();
    return value.filter((item): item is RunScriptEntry => {
      if (typeof item !== 'string' && (!item || typeof item !== 'object' || Array.isArray(item) || Object.values(item).some((value) => typeof value !== 'string' && typeof value !== 'boolean'))) return false;
      const key = JSON.stringify(typeof item === 'string' ? item : Object.entries(item).sort(([a], [b]) => a.localeCompare(b)));
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).slice(0, MAX_HISTORY);
  }
}
