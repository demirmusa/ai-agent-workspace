import { ControlError } from './types.js';
import type { ControlStore } from './store.js';

const MAX_TITLE = 240, MAX_DESCRIPTION = 200_000;
const ID = /^[A-Za-z0-9_.:-]{1,200}$/;

export interface TaskDraft { projectId: string | null; title: string; description: string; updatedAt: string }

/** Whose draft it is: signed-in people each have their own; single-user mode has one, kept as ''. */
const ownerKey = (owner: string | undefined): string => owner ?? '';

/**
 * The unsaved new-task form, kept in the control database so a crash, reload or restart never loses what was typed.
 * `owner` is the signed-in person on a multi-user service.
 */
export class TaskDraftMemory {
  constructor(private readonly store: ControlStore) {}

  get(owner?: string): TaskDraft | null {
    const stored = this.store.read((tables) => tables.taskDrafts.get(ownerKey(owner)));
    if (!stored) return null;
    try { const draft = this.clean(stored); return draft && { ...draft, updatedAt: stored.updatedAt }; } catch { return null; }
  }

  /** Saves the draft; an empty title and description removes it. */
  save(value: unknown, owner?: string): TaskDraft | null {
    const draft = this.clean(value);
    if (draft) this.store.update((tables) => tables.taskDrafts.put(draft, { key: ownerKey(owner) }));
    else this.clear(owner);
    return draft;
  }

  clear(owner?: string): void { this.store.update((tables) => tables.taskDrafts.delete(ownerKey(owner))); }

  private clean(value: unknown): TaskDraft | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ControlError('Task draft must be an object.');
    const { projectId, title, description } = value as Record<string, unknown>;
    if (typeof title !== 'string' || typeof description !== 'string') throw new ControlError('Task draft needs a title and a description.');
    if (title.length > MAX_TITLE || description.length > MAX_DESCRIPTION) throw new ControlError('Task draft is too large.');
    if (projectId != null && (typeof projectId !== 'string' || !ID.test(projectId))) throw new ControlError('Invalid task draft project.');
    if (!title.trim() && !description.trim()) return null;
    return { projectId: projectId ?? null, title, description, updatedAt: new Date().toISOString() };
  }
}
