/**
 * Task runs and project terminals share one table: both own terminal replays by run id. A terminal has a project and a
 * `terminal_kind` and no task (its empty `taskId` is stored as NULL); a task run has a task. The execution snapshot,
 * written once when a run starts, and the agent's reply are 1:1 side tables.
 */
import type { AgentDefinition, ExecutionSnapshot, ProjectTerminal, Run, RunExecutionInfo, RunUsage, SkillDefinition } from '../../types.js';
import { aggregate, integer, list, real, skip, struct, text, boolean } from '../mapping.js';
import { agentFields, command, historyResume, runTrigger, skillFields } from './shared.js';
import { NATIVE_CONTRACT } from '../../../shared/contract/native-contract.js';

/** A run, or a project terminal with its own fields. */
export type RunRecord = Run & Partial<Omit<ProjectTerminal, keyof Run>>;
type Of<K extends keyof Run> = NonNullable<Run[K]>;
type DirectoryEntry = NonNullable<ExecutionSnapshot['directory']>[number];

/** Compare offsets as instants. Ties keep the first run in collection order (state-view.ts latestRunIds). */
export const RUN_RECENCY = ['julianday(started_at) DESC', 'position'];
export const AGENT_RUN = "provider <> 'command'";
/** Rows of task runs and of project terminals in the shared table. */
export const TASK_RUNS = 'terminal_kind IS NULL', PROJECT_TERMINALS = 'terminal_kind IS NOT NULL';
export const ACTIVE_RUN = "status IN ('running', 'waiting', 'paused')";
export const UNFINISHED_RUN = `status NOT IN ('${NATIVE_CONTRACT.runs.endedStatuses.join("', '")}')`;
export const FINISHED_RUN = `${TASK_RUNS} AND finished_at IS NOT NULL AND NOT (${ACTIVE_RUN})`;

const executionSnapshot = struct<ExecutionSnapshot>({
  agent: struct<AgentDefinition>(agentFields).nullable().prefix('agent_'),
  skills: list(struct<SkillDefinition>(skillFields)),
  provider: text(), model: text().optional(), reasoningEffort: text().optional(), account: text().optional(),
  command: command.optional(), instructions: text(), context: text(),
  task: struct<ExecutionSnapshot['task']>({ title: text(), description: text() }).prefix('task_'),
  createdAt: text(), terminalMode: text().optional(),
  directory: list(struct<DirectoryEntry>({ id: text(), name: text(), provider: text(), description: text(), capabilities: list(text('capability')).optional() })).optional(),
});

export const runs = aggregate<RunRecord>({
  table: 'runs', owner: 'run_id', prefix: 'run', key: { field: 'id' }, order: 'position',
  fields: {
    id: text(), taskId: text().blankAsNull().references('tasks'), status: text(), provider: text(),
    startedAt: text(), finishedAt: text().nullable(), exitCode: integer().nullable(),
    workspacePath: text().optional(), executionMode: text(), sessionId: text().optional(), pid: integer().optional(),
    pendingCommands: list(text('command')), continuation: integer(),
    historyResume: historyResume.optional(),
    executionSnapshot: executionSnapshot.optional().inTable('run_snapshots', 'run_snapshot'),
    skillsDirectory: text().optional(), terminalMode: text().optional(), inputDirectory: text().optional(), cols: integer().optional(), rows: integer().optional(),
    // The in-memory replay is stored as terminal chunks, never with the run.
    terminalOutput: skip(),
    terminalLength: integer().optional(),
    terminalResizes: list(struct<Of<'terminalResizes'>[number]>({ offset: integer(), cols: integer(), rows: integer() })).optional(),
    activeMs: integer().optional(), lastResumedAt: text().optional(), lastActivityAt: text().optional(), stageIndex: integer().optional(), workflowId: text().optional(),
    reply: text().optional().inTable('run_texts'),
    executionInfo: struct<RunExecutionInfo>({
      model: text().optional(), reasoningEffort: text().optional(), modelSource: text().optional(), branch: text().optional(),
      detached: boolean().optional(), worktreePath: text().optional(), cwd: text().optional(),
    }).optional().prefix('ei_'),
    usage: struct<RunUsage>({ inputTokens: integer(), outputTokens: integer(), cacheReadTokens: integer(), cacheWriteTokens: integer(), totalTokens: integer(), costUsd: real().nullable(), recordedAt: text() }).optional().prefix('u_'),
    credentialSource: struct<Of<'credentialSource'>>({ teamId: text(), source: text() }).optional().prefix('cs_'),
    pullRequest: struct<Of<'pullRequest'>>({ number: integer(), url: text().optional() }).optional().prefix('pr_'),
    triggeredBy: runTrigger.optional(),
    handoff: struct<Of<'handoff'>>({ fromRunId: text(), fromProvider: text(), fromAgentName: text(), mode: text(), reason: text().optional(), summaryModel: text().optional() }).optional().prefix('hf_'),
    // Project terminals only.
    projectId: text().optional().references('projects'), terminalKind: text().optional(), title: text().optional(), scriptId: text().optional(),
    scriptArgs: text().optional(), account: text().optional(), resumeSessionId: text().optional(),
  },
  checks: ['CHECK ((task_id IS NULL) = (terminal_kind IS NOT NULL))'],
  indexes: [
    { name: 'runs_task', columns: ['task_id'], where: 'task_id IS NOT NULL' },
    { name: 'runs_recent', columns: ['task_id', ...RUN_RECENCY], where: TASK_RUNS },
    { name: 'runs_recent_agent', columns: ['task_id', ...RUN_RECENCY], where: `${TASK_RUNS} AND ${AGENT_RUN}` },
    { name: 'runs_started', columns: ['started_at', 'id'], where: TASK_RUNS },
    { name: 'runs_finished', columns: ['finished_at', 'id', 'task_id'], where: FINISHED_RUN },
    { name: 'runs_project', columns: ['project_id'], where: 'project_id IS NOT NULL' },
    // A single sparse index serves both the terminal catalog and the unfinished task runs at startup.
    { name: 'runs_workspace', columns: ['position'], where: `${PROJECT_TERMINALS} OR ${UNFINISHED_RUN}` },
    { name: 'runs_live', columns: ['status'], where: ACTIVE_RUN },
    { name: 'runs_running', columns: ['task_id'], where: "status = 'running'" },
    // Terminal conversion checks candidate IDs across providers. Session links also constrain the provider.
    { name: 'runs_session_by_id', columns: ['lower(session_id)', 'provider'], where: 'session_id IS NOT NULL' },
    { name: 'runs_resumed_session', columns: ['hr_provider', 'lower(hr_session_id)'], where: 'hr_session_id IS NOT NULL' },
    { name: 'run_snapshots_agent', table: 'run_snapshots', columns: ['agent_id'], where: 'agent_id IS NOT NULL' },
  ],
});
