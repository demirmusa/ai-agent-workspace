import type { ControlStore } from '../../store.js';
import type { ControlEvent, TaskMessage } from '../../types.js';

/** Every stored event of a store, oldest first (store-journal.ts reads them from the database). */
export const storedEvents = (store: ControlStore): ControlEvent[] => store.journal.events({ limit: 1_000_000 }).items;
/** Every stored task message of a store, oldest first. */
export const storedMessages = (store: ControlStore): TaskMessage[] => store.journal.messages({ limit: 1_000_000 }).items;
