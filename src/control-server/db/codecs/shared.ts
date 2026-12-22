/**
 * Structs that more than one record type holds; each has its one mapping here, and every table that holds it uses it.
 * A struct's columns are prefixed where it is used (`hr_`, `tb_`, `command_`), so the same struct maps to the same
 * column names on every table.
 */
import type { HistoryResume, RunTrigger, SkillDefinition, SkillFile } from '../../types.js';
import { boolean, integer, list, struct, text, type Fields } from '../mapping.js';

/** A command line: `command_executable` and the child table `<prefix>_command_args`. */
export const command = struct<{ executable: string; args: string[] }>({ executable: text(), args: list(text('arg')) });

/** The provider session a task or run resumes. */
export const historyResume = struct<HistoryResume>({ sourceId: text(), sessionId: text(), provider: text(), initialMessage: text(), recorded: boolean().optional() }).prefix('hr_');

/** The code host account whose work item or comment asked for work. */
export const runTrigger = struct<RunTrigger>({ host: text(), hostName: text(), account: text(), userId: text().optional(), name: text().optional() }).prefix('tb_');

/** A skill file keeps its content and encoding as given: base64 content stays text, so it reads back unchanged. */
export const skillFields: Fields<SkillDefinition> = {
  id: text(), name: text(), description: text(), content: text(),
  files: list(struct<SkillFile>({ path: text(), content: text(), encoding: text().optional(), executable: boolean().optional() })),
  revision: integer(), createdAt: text(), updatedAt: text(),
};
