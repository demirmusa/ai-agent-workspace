/** Every repository of a control database with schema version 2 (see schema.ts), on one connection. */
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { StoredChangeFeed } from '../service/code-host-changes.js';
import type { TaskDraft } from '../task-draft.js';
import type { AgentDefinition, CodeHostWatch, PlannerMessage, Project, ProjectWorkspace, ProviderModelCatalog, Question, SkillDefinition, Task, TaskSchedule, WorkflowDefinition } from '../types.js';
import { agents, skills, workflows } from './codecs/catalog.js';
import { changeFeed, codeHostWatch, ignoredWorkItems, type IgnoredWorkItems } from './codecs/code-host.js';
import { projects, workspaces } from './codecs/projects.js';
import { PROJECT_TERMINALS, runs, TASK_RUNS, type RunRecord } from './codecs/runs.js';
import { providerCatalogs, taskDrafts } from './codecs/service.js';
import { tasks } from './codecs/tasks.js';
import { plannerMessages, questions, schedules } from './codecs/work.js';
import { AuditTable, openEvents, openMessages, type Journal } from './journal.js';
import { Records } from './records.js';
import { Claims, MetaValues, RunScriptHistory } from './service-tables.js';
import type { ControlEvent, TaskMessage } from '../types.js';

export interface Repositories {
  /** User projects; the general workspace is the project row with `general = 1`. */
  projects: Records<Project>; generalWorkspace: Records<Project>; workspaces: Records<ProjectWorkspace>;
  tasks: Records<Task>;
  /** Task runs and project terminals: one table, told apart by `terminal_kind`. */
  runs: Records<RunRecord>; terminals: Records<RunRecord>;
  questions: Records<Question>; plannerMessages: Records<PlannerMessage>; schedules: Records<TaskSchedule>;
  agents: Records<AgentDefinition>; skills: Records<SkillDefinition>; workflows: Records<WorkflowDefinition>;
  /** Keyed by project id. */
  codeHostWatch: Records<CodeHostWatch>; ignoredWorkItems: Records<IgnoredWorkItems>;
  /** One record, keyed CHANGE_FEED. */
  changeFeed: Records<StoredChangeFeed>;
  /** Keyed by provider. */
  providerCatalogs: Records<ProviderModelCatalog>;
  /** Keyed by owner ('' in single-user mode). */
  taskDrafts: Records<TaskDraft>;
  events: Journal<ControlEvent>; messages: Journal<TaskMessage>; audit: AuditTable;
  meta: MetaValues; claims: Claims; runScriptHistory: RunScriptHistory;
  /** Whether `table` (one a foreign key references) has the row `key`. */
  exists(table: string, key: string): boolean;
  /**
   * Runs `work` on a savepoint inside the caller's transaction. When it throws, what it wrote is undone and the error is
   * returned; the transaction goes on, so one record the tables refuse does not keep the others from being written.
   */
  isolated(work: () => void): Error | undefined;
}

export function openRepositories(db: DatabaseSync): Repositories {
  const lookups = new Map<string, StatementSync>();
  return {
    projects: new Records(db, projects, 'general IS NOT 1'), generalWorkspace: new Records(db, projects, 'general = 1'), workspaces: new Records(db, workspaces),
    tasks: new Records(db, tasks), runs: new Records(db, runs, TASK_RUNS), terminals: new Records(db, runs, PROJECT_TERMINALS),
    questions: new Records(db, questions), plannerMessages: new Records(db, plannerMessages), schedules: new Records(db, schedules),
    agents: new Records(db, agents), skills: new Records(db, skills), workflows: new Records(db, workflows),
    codeHostWatch: new Records(db, codeHostWatch), ignoredWorkItems: new Records(db, ignoredWorkItems), changeFeed: new Records(db, changeFeed),
    providerCatalogs: new Records(db, providerCatalogs), taskDrafts: new Records(db, taskDrafts),
    events: openEvents(db), messages: openMessages(db), audit: new AuditTable(db),
    meta: new MetaValues(db), claims: new Claims(db), runScriptHistory: new RunScriptHistory(db),
    exists(table, key) {
      let lookup = lookups.get(table);
      if (!lookup) lookups.set(table, lookup = db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`));
      return lookup.get(key) !== undefined;
    },
    isolated(work) {
      db.exec('SAVEPOINT isolated');
      try { work(); db.exec('RELEASE isolated'); return undefined; }
      catch (error) { db.exec('ROLLBACK TO isolated'); db.exec('RELEASE isolated'); return error instanceof Error ? error : new Error(String(error)); }
    },
  };
}
