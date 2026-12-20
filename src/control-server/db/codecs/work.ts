/** Questions agents ask, the planner conversation, and schedules: records that belong to a task or a project. */
import type { PlannerMessage, Question, ScheduleOutcome, ScheduleRecurrence, ScheduleTaskTemplate, TaskSchedule, TerminalPrompt } from '../../types.js';
import { aggregate, boolean, integer, list, struct, text, union } from '../mapping.js';
import { command } from './shared.js';

export const questions = aggregate<Question>({
  table: 'questions', owner: 'question_id', prefix: 'question', key: { field: 'id' }, order: 'position',
  fields: {
    id: text(), runId: text().references('runs'), taskId: text().references('tasks'), kind: text().optional(), source: text().optional(),
    text: text(), answer: text().nullable(), status: text(), createdAt: text(), answeredAt: text().nullable(),
    prompt: struct<TerminalPrompt>({
      title: text().optional(), question: text(), context: list(text('line')), command: text().optional(),
      options: list(struct<TerminalPrompt['options'][number]>({ label: text(), selected: boolean() })),
    }).optional(),
  },
  indexes: [
    { name: 'questions_task', columns: ['task_id'] },
    { name: 'questions_created', columns: ['created_at', 'id'] },
    { name: 'questions_run', columns: ['run_id'] },
    { name: 'questions_pending', columns: ['status'], where: "status = 'pending'" },
  ],
});

export const plannerMessages = aggregate<PlannerMessage>({
  table: 'planner_messages', owner: 'message_id', prefix: 'planner_message', key: { field: 'id' }, order: 'position',
  fields: { id: text(), projectId: text().references('projects'), role: text(), text: text(), createdAt: text(), taskIds: list(text('task_id')).optional() },
  indexes: [{ name: 'planner_messages_project', columns: ['project_id'] }],
});

export const schedules = aggregate<TaskSchedule>({
  table: 'schedules', owner: 'schedule_id', prefix: 'schedule', key: { field: 'id' }, order: 'position',
  fields: {
    id: text(), projectId: text().references('projects'), name: text(), description: text(), enabled: boolean(),
    recurrence: union<ScheduleRecurrence, 'kind'>('kind', {
      once: { at: text() },
      interval: { every: integer(), unit: text() },
      daily: { times: list(text('time')), weekdays: list(integer('weekday')) },
      monthly: { times: list(text('time')), days: list(integer('day')) },
      cron: { expression: text() },
    }).prefix('rec_'),
    timezone: text(), startAt: text(), endAt: text().nullable(), maxRuns: integer().nullable(), overlap: text(), catchUp: text(),
    task: struct<ScheduleTaskTemplate>({
      title: text(), description: text(), agentId: text().nullable(), provider: text().optional(), model: text().optional(), reasoningEffort: text().optional(),
      command: command.optional(), skillIds: list(text('skill_id')), tags: list(text('name')), priority: integer(), terminalMode: text().optional(),
      preferNativeTerminal: boolean().optional(), workflowId: text().nullable(), autoMerge: boolean().nullable(), baseBranch: text().optional(),
    }).prefix('t_'),
    nextRunAt: text().nullable(), lastRunAt: text().nullable(), lastTaskId: text().nullable(), runCount: integer(),
    lastOutcome: struct<ScheduleOutcome>({ at: text(), status: text(), message: text(), taskId: text().optional(), occurrence: text().optional() }).optional().prefix('lo_'),
    revision: integer(), createdAt: text(), updatedAt: text(),
  },
  indexes: [{ name: 'schedules_project', columns: ['project_id'] }, { name: 'schedules_due', columns: ['next_run_at'], where: 'enabled = 1' }],
});
