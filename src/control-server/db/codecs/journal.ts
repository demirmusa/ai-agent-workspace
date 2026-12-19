/**
 * The append-only journals: events and task messages, and the audit log. Each is ordered by its `seq`, which is also
 * the cursor of a page. The journals reference tasks and runs by id without foreign keys: deleting a task deletes its
 * journal in the same transaction, and the journal is pruned on its own.
 */
import type { AuditActor, AuditRecord } from '../../audit-log.js';
import type { ControlEvent, RunTrigger, TaskMessage } from '../../types.js';
import { aggregate, freeForm, openStruct, sequence, struct, text } from '../mapping.js';
import { runTrigger } from './shared.js';

/**
 * The event data keys that get their own typed columns, so the journal can be queried by them (a project's sync
 * events, a question's events). Any other key, a known key whose value has another type, and data that is not an object
 * are kept in the value tree `event_data_fields`.
 */
export interface EventData {
  projectId?: string; url?: string; sha?: string; questionId?: string; requestId?: string; scheduleId?: string; occurrence?: string;
  scope?: string; repository?: string; reason?: string; action?: string; jobId?: string; host?: string; source?: string;
  triggeredBy?: RunTrigger;
}

export const events = aggregate<ControlEvent>({
  table: 'events', owner: 'event_id', prefix: 'event', key: { field: 'id' }, order: 'seq',
  fields: {
    id: text(), runId: text().nullable(), taskId: text().nullable(), type: text(), message: text(), createdAt: text(),
    data: openStruct<EventData>({
      projectId: text().optional(), url: text().optional(), sha: text().optional(), questionId: text().optional(), requestId: text().optional(),
      scheduleId: text().optional(), occurrence: text().optional(), scope: text().optional(), repository: text().optional(), reason: text().optional(),
      action: text().optional(), jobId: text().optional(), host: text().optional(), source: text().optional(), triggeredBy: runTrigger.optional(),
    }).optional().nullable().prefix(''),
  },
  indexes: [
    { name: 'events_task', columns: ['task_id', 'seq'], where: 'task_id IS NOT NULL' },
    { name: 'events_run', columns: ['run_id', 'seq'], where: 'run_id IS NOT NULL' },
    { name: 'events_project_type', columns: ['project_id', 'type', 'seq'], where: 'project_id IS NOT NULL' },
  ],
});

export const messages = aggregate<TaskMessage>({
  table: 'messages', owner: 'message_id', prefix: 'message', key: { field: 'id' }, order: 'seq',
  fields: { id: text(), taskId: text(), runId: text().nullable(), agentId: text().nullable(), authorType: text(), authorName: text(), text: text(), createdAt: text() },
  indexes: [{ name: 'messages_task', columns: ['task_id', 'seq'] }, { name: 'messages_run', columns: ['run_id', 'seq'], where: 'run_id IS NOT NULL' }],
});

/** Who acted: the person, token or run, whichever the record names first; the audit log filters by it. */
export const AUDIT_ACTOR = 'COALESCE(actor_user_id, actor_token_id, actor_run_id)';
export const audit = aggregate<AuditRecord>({
  table: 'audit', owner: 'audit_id', prefix: 'audit', key: { field: 'id' }, order: 'seq',
  fields: {
    id: text(), seq: sequence(), at: text(), category: text(), type: text(), source: text(),
    actor: struct<AuditActor>({ kind: text(), name: text(), userId: text().optional(), tokenId: text().optional(), runId: text().optional() }),
    message: text(), projectId: text().optional(), teamId: text().optional(), taskId: text().optional(),
    data: freeForm().optional().segment('details'),
  },
  indexes: [
    { name: 'audit_at', columns: ['at'] },
    { name: 'audit_category', columns: ['category', 'seq'] },
    { name: 'audit_actor', columns: [AUDIT_ACTOR, 'seq'] },
    { name: 'audit_project', columns: ['project_id', 'seq'] },
    { name: 'audit_team', columns: ['team_id', 'seq'] },
  ],
});
