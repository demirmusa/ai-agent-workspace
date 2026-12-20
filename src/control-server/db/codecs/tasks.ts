/** Tasks. Large or rarely read parts (the worktree, a workflow's frozen definition, a history transfer, the conversation context) are 1:1 side tables. */
import type { HandoffRequest, Task, TaskSession, WorkflowDefinition, WorkItemLink } from '../../types.js';
import type { HistoryTaskSource } from '../../history-import.js';
import { aggregate, boolean, freeForm, integer, list, map, real, struct, text } from '../mapping.js';
import { command, historyResume, runTrigger, workflowFields } from './shared.js';

type Of<K extends keyof Task> = NonNullable<Task[K]>;

export const CONTINUATION_TASK = 'COALESCE(session_continuation, 0) <> 0';
export const LIVE_TASK_STATUSES: ReadonlySet<Task['status']> = new Set(['ready', 'running', 'waiting', 'paused', 'review', 'completing']);
export const OPEN_TASK_STATUSES: readonly Task['status'][] = ['backlog', ...LIVE_TASK_STATUSES, 'failed'];
/** Use the identical predicate in the partial index and the picker so LIMIT stops the ordered scan. */
export const UNARCHIVED_TASK = "(archived_at IS NULL OR archived_at = '')";
export const DEPENDENCY_CANDIDATE = `${UNARCHIVED_TASK} AND status IN ('${OPEN_TASK_STATUSES.join("', '")}')`;
const SCHEDULED_BACKLOG = "status = 'backlog' AND scheduled_at IS NOT NULL AND scheduled_at <> ''";
export const LIVE_TASK = `${UNARCHIVED_TASK} AND (status IN ('${[...LIVE_TASK_STATUSES].join("', '")}') OR (${SCHEDULED_BACKLOG}))`;
export const STATUS_GROUP = ['project_id', 'status'];
export const TASKS_UPDATED_INDEX = 'tasks_updated';
export const MILESTONE_TASK = 'milestone_id IS NOT NULL AND COALESCE(session_continuation, 0) = 0';
export const filled = (column: string): string => `COALESCE(${column}, '') <> ''`;
export const VERIFIED_DELIVERY = `status = 'done' AND ${filled('delivery_verified_at')}`;
export const PENDING_DELIVERY_TARGET = `(${filled('task_branch')} OR COALESCE(pr_number, 0) <> 0 OR COALESCE(wi_number, 0) <> 0) AND NOT (${VERIFIED_DELIVERY})`;

export const tasks = aggregate<Task>({
  table: 'tasks', owner: 'task_id', prefix: 'task', key: { field: 'id' }, order: 'position',
  fields: {
    id: text(), projectId: text().references('projects'), title: text(), description: text(), status: text(),
    archivedAt: text().optional(), deliveryVerifiedAt: text().optional(), queueOrder: real().optional(), priority: integer(),
    provider: text(), model: text().optional(), baseBranch: text().optional(), taskBranch: text().optional(),
    command: command.optional(),
    agentId: text().optional().nullable(), skillIds: list(text('skill_id')).optional(),
    providerOverride: text().optional(), modelOverride: text().optional(), reasoningEffort: text().optional(), account: text().optional(),
    attachedFiles: list(text('path')).optional(), terminalMode: text().optional(), tags: list(text('name')).optional(), milestoneId: text().optional(),
    autoMerge: boolean().optional().nullable(), workflowId: text().optional().nullable(), workflowRequested: boolean().optional(),
    requestedActions: list(text('action')).optional(),
    workflowProgress: struct<Of<'workflowProgress'>>({ definition: struct<WorkflowDefinition>(workflowFields).prefix('def_').segment('definition'), stepIndex: integer(), status: text() })
      .optional().inTable('task_workflow_progress'),
    pullRequest: struct<Of<'pullRequest'>>({ number: integer(), url: text().optional(), headSha: text().optional(), merged: boolean().optional(), mergeRequested: boolean().optional(), mergeStatus: text().optional() })
      .optional().prefix('pr_'),
    worktree: struct<Of<'worktree'>>({
      path: text(), branch: text(), mainBranch: text(), repositoryPath: text(), gitDirectory: text().optional(), gitCommonDirectory: text().optional(),
      mergedSha: text().optional(), mergeError: text().optional(), mergeRequested: boolean().optional(), cleanedAt: text().optional(),
      cleanupError: text().optional(), cleanupWarning: text().optional(), sourceBranch: text().optional(),
    }).optional().inTable('task_worktrees'),
    queueReason: text().optional(), freshStart: boolean().optional(),
    queuedContinuation: struct<Of<'queuedContinuation'>>({
      instruction: text(), confirmationRequired: boolean(), mergeRecovery: boolean().optional(), queuedAt: text().optional(),
      awaitingSlot: boolean().optional(), allowHistoryFallback: boolean().optional(), openSession: boolean().optional(),
    }).optional().prefix('qc_'),
    externalDependency: boolean().optional(), preferNativeTerminal: boolean().optional(),
    historyResume: historyResume.optional(),
    handoffRequest: struct<HandoffRequest>({ runId: text(), provider: text(), agentName: text(), reason: text(), detectedAt: text(), resetsAt: text().optional(), resumeAt: text().optional() })
      .optional().prefix('ho_'),
    sessions: list(struct<TaskSession>({ runId: text(), provider: text(), sessionId: text(), agentId: text().nullable(), agentName: text(), model: text().optional(), source: text(), recordedAt: text() })).optional(),
    sessionContinuation: boolean().optional(),
    historyTransfer: struct<Of<'historyTransfer'>>({ sourceTaskId: text(), transcript: text(), warnings: list(text('warning')) }).optional().inTable('task_history_transfers', 'task_history_transfer'),
    conversationContext: text().optional().inTable('task_texts'),
    forkedFromTaskId: text().optional(),
    externalHistory: struct<HistoryTaskSource>({ sourceId: text(), provider: text(), sessionId: text(), importedAt: text(), status: text(), syncedStatus: text() }).optional().prefix('eh_'),
    dependsOn: list(text('depends_on_id')), autoStart: boolean(), currentRunId: text().nullable(),
    scheduledAt: text().optional(),
    usageTrigger: struct<Of<'usageTrigger'>>({ provider: text(), window: text(), windowMinutes: integer(), withinMinutes: integer(), mode: text().optional(), resetsAt: text().optional() }).optional().prefix('ut_'),
    // Each plugin's data on the task, any JSON value: a value tree per plugin.
    pluginData: map('plugin_id', freeForm().segment('values')).optional(),
    scheduleId: text().optional(), scheduledFor: text().optional(),
    remoteInstructions: list(text('instruction')).optional(),
    triggeredBy: runTrigger.optional(),
    workItem: struct<WorkItemLink>({
      number: integer(), url: text().optional(), remoteId: text().optional(), boardItemId: text().optional(), updatedAt: text().optional(), lastSyncedAt: text().optional(),
      baseline: struct<NonNullable<WorkItemLink['baseline']>>({ title: text(), description: text(), status: text(), labels: list(text('name')).optional(), milestone: integer().optional().nullable() }).optional().prefix('wi_base_'),
    }).optional().prefix('wi_'),
    createdAt: text(), updatedAt: text(),
  },
  indexes: [
    // Active board columns seek by project, status and NULL archive date. The same index covers status counts.
    { name: 'tasks_project_board', columns: [...STATUS_GROUP, 'archived_at', 'updated_at', 'id', 'session_continuation'] },
    { name: 'tasks_milestones', columns: ['project_id', 'milestone_id', 'status'], where: MILESTONE_TASK },
    { name: 'tasks_status', columns: ['status', 'archived_at'] },
    { name: 'tasks_scheduled', columns: ['status', 'scheduled_at'], where: SCHEDULED_BACKLOG },
    { name: 'tasks_queue_order', columns: ['position'], where: 'queue_order IS NOT NULL' },
    { name: 'tasks_slot', columns: ['position'], where: 'qc_awaiting_slot = 1' },
    { name: 'tasks_handoff', columns: ['position'], where: 'ho_run_id IS NOT NULL' },
    { name: 'tasks_pending_delivery', columns: ['status'], where: PENDING_DELIVERY_TARGET },
    { name: 'tasks_created', columns: ['created_at', 'id'] },
    { name: 'tasks_dependency', columns: ['project_id', 'created_at', 'id'], where: DEPENDENCY_CANDIDATE },
    { name: TASKS_UPDATED_INDEX, columns: ['updated_at', 'id'] },
    { name: 'tasks_work_item', columns: ['project_id', 'wi_number'], where: 'wi_number IS NOT NULL' },
    { name: 'tasks_schedule', columns: ['schedule_id'], where: 'schedule_id IS NOT NULL' },
    { name: 'tasks_external_session', columns: ['eh_provider', 'lower(eh_session_id)', 'project_id'], where: 'eh_session_id IS NOT NULL' },
    { name: 'tasks_resumed_session', columns: ['hr_provider', 'lower(hr_session_id)', 'project_id'], where: 'hr_session_id IS NOT NULL' },
    { name: 'tasks_imported', columns: ['project_id', 'position'], where: 'eh_source_id IS NOT NULL AND current_run_id IS NULL' },
    { name: 'task_depends_on_target', table: 'task_depends_on', columns: ['depends_on_id'] },
    { name: 'task_sessions_session', table: 'task_sessions', columns: ['provider', 'session_id'] },
  ],
});
