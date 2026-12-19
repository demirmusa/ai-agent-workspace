/**
 * Synthetic records shaped like real ones (every field in use, Turkish text, large texts, legacy-free), for the
 * relational storage tests. No value comes from a real database.
 */
import type { AuditRecord } from '../../audit-log.js';
import type { ControlEvent, Project, ProjectWorkspace, ProviderModelCatalog, Question, AgentDefinition, SkillDefinition, Task, TaskMessage, TaskSchedule, WorkflowDefinition, PlannerMessage, CodeHostWatch } from '../../types.js';
import type { RunRecord } from '../../db/codecs/runs.js';

const at = (minute: number): string => new Date(Date.UTC(2026, 11, 1, 9, minute)).toISOString();
export const TURKISH = 'Çalışma ağacı: İstanbul’da ılık şüphe; ĞÜŞİÖÇ ğüşıöç';

export const generalWorkspace: Project = {
  id: 'general', name: 'Genel çalışma alanı', description: '', repositoryPath: '/data/general', connection: null, createdAt: at(0), updatedAt: at(1),
  general: true, useWorktree: false, mainBranch: 'main', labels: [], runScripts: [], autoMerge: true, defaultBranch: 'main', systemPrompt: '',
};

/** A project with every optional field, a GitHub-like connection and provider overrides with empty lists and maps. */
export const fullProject: Project = {
  id: 'project_full', name: `Proje ${TURKISH}`, description: 'Açıklama', repositoryPath: 'D:/repos/örnek', createdAt: at(2), updatedAt: at(3),
  taskMergeMode: null, autoMerge: false, defaultBranch: 'develop', mainBranch: 'main', useWorktree: true, systemPrompt: 'Kısa yaz.', maxConcurrent: 2,
  reviewSlot: 'release', currentMilestoneId: null, agentHandoffMode: 'summary', autoStartWorkItems: true, autoStartLabel: 'ai', linkedUsersOnly: false,
  teamId: 'team_1', workspaceId: 'workspace_work',
  worker: { image: 'ghcr.io/example/worker:1', cpuLimit: '2', memoryLimit: '4Gi', pidsLimit: 512 },
  providerSettings: {
    defaultProvider: 'claude', providerArgs: { claude: ['--verbose', '--model', 'x'], codex: [] }, addedProviders: ['claude', 'codex', 'custom_1'],
    defaultModels: { claude: 'opus' }, disabledModels: { codex: ['o3', 'o4-mini'], claude: [] }, autoModeProviders: [],
    customProviders: [{ id: 'custom_1', name: 'Özel', executable: 'run-agent', args: ['--json'] }, { id: 'custom_2', name: 'Boş', executable: 'x', args: [] }],
    modelAutoMerge: { claude: { opus: true, sonnet: false }, codex: {} },
  },
  connection: {
    host: 'github', repository: 'example/örnek', owner: 'example', number: 7, ownerType: 'organization', statusField: 'Status',
    statuses: { backlog: 'Backlog', ready: 'Ready', running: 'In progress', done: 'Done' }, archived: false, note: null, emptyList: [], emptyMap: {},
  },
  labels: [{ name: 'hata', color: 'd73a4a', description: 'Bir şey bozuk' }, { name: 'ai', color: '0e8a16', description: '' }],
  milestones: [
    { id: 'milestone_1', title: 'Sürüm 1', description: '', dueOn: '2027-01-15', state: 'open', createdAt: at(4), updatedAt: at(5), remote: { number: 3, url: 'https://example.test/m/3', baseline: { title: 'Sürüm 1', description: '', dueOn: null, state: 'open' } } },
    { id: 'milestone_2', title: 'Kapandı', description: 'x', dueOn: null, state: 'closed', createdAt: at(6), updatedAt: at(7), closedAt: at(8) },
  ],
  milestoneDeletions: [12, 13], runScripts: [{ id: 'script_1', name: 'Test', path: 'package.json', npmScript: 'test', askArgs: true }, { id: 'script_2', name: 'Komut', command: 'echo ok', args: '--x' }],
};
/** An Azure-like connection: a list of groups instead of a status map. */
export const azureProject: Project = {
  id: 'project_azure', name: 'Azure', description: '', repositoryPath: '/r/a', createdAt: at(9), updatedAt: at(9), taskMergeMode: 'branch',
  connection: { host: 'azure-devops', repository: 'org/project/repo', areaPath: 'Proje\\Takım', workItemType: 'Issue', trustedGroups: ['[Proje]\\Contributors', 'Yöneticiler'], statuses: {} },
  providerSettings: {}, currentMilestoneId: 'milestone_x',
};
export const minimalProject: Project = { id: 'project_min', name: 'Min', description: '', repositoryPath: '/r/m', connection: null, createdAt: at(10), updatedAt: at(10) };

export const workspace: ProjectWorkspace = { id: 'workspace_work', name: 'İş', createdAt: at(1), updatedAt: at(1), default: true };

export const agent: AgentDefinition = {
  id: 'agent_reviewer', name: 'İnceleyici', description: 'Reviews', provider: 'claude', model: 'opus', reasoningEffort: 'high',
  command: { executable: 'claude', args: ['--print'] }, instructions: 'Dikkatli incele.', context: '', skillIds: ['skill_1', 'skill_2'], enabled: true,
  capabilities: ['review', 'test'], terminalMode: 'pty', templateSource: { templateId: 'tpl', url: 'https://example.test/t', repository: 'example/templates', revision: 'abc', license: 'MIT' },
  revision: 3, createdAt: at(11), updatedAt: at(12),
};
export const minimalAgent: AgentDefinition = { id: 'agent_min', name: 'Min', description: '', provider: 'command', instructions: '', context: '', skillIds: [], enabled: false, revision: 1, createdAt: at(13), updatedAt: at(13) };
export const skill: SkillDefinition = {
  id: 'skill_1', name: 'Yazım', description: 'Türkçe yazım', content: `# Beceri\n${TURKISH}`, revision: 2, createdAt: at(14), updatedAt: at(15),
  files: [{ path: 'scripts/run.sh', content: '#!/bin/sh\necho ok\n', executable: true }, { path: 'img/logo.png', content: 'iVBORw0KGgo=', encoding: 'base64' }, { path: 'README.md', content: '', encoding: 'utf8', executable: false }],
};
export const workflow: WorkflowDefinition = {
  id: 'workflow_1', name: 'Gözden geçir', description: '', projectId: 'project_full', enabled: true, trigger: 'requested', revision: 1, createdAt: at(16), updatedAt: at(16),
  steps: [{ id: 'step_1', name: 'Yaz', agentId: 'agent_min', instructions: 'Yaz.', condition: 'always' }, { id: 'step_2', name: 'Dağıt', agentId: 'agent_reviewer', instructions: '', condition: 'deploy_requested' }],
};
export const globalWorkflow: WorkflowDefinition = { ...workflow, id: 'workflow_global', projectId: null, steps: [] };

/** A task with every field, including a 183 KB conversation context and plugin data of every free-form shape. */
export const fullTask: Task = {
  id: 'task_full', projectId: 'project_full', title: `Görev ${TURKISH}`, description: `Açıklama\n${'ş'.repeat(2000)}`, status: 'review',
  archivedAt: at(20), deliveryVerifiedAt: at(21), queueOrder: 1.5, priority: 3, provider: 'claude', model: 'opus', baseBranch: 'main', taskBranch: 'aiws/task-full',
  command: { executable: 'claude', args: [] }, agentId: null, skillIds: ['skill_1'], providerOverride: 'codex', modelOverride: 'o3', reasoningEffort: 'medium', account: 'work',
  attachedFiles: ['src/a.ts', 'docs/ö.md'], terminalMode: 'pty', tags: ['hata', 'ai'], milestoneId: 'milestone_1', autoMerge: null, workflowId: null, workflowRequested: false,
  requestedActions: ['deploy'],
  workflowProgress: { definition: workflow, stepIndex: 1, status: 'running' },
  pullRequest: { number: 42, url: 'https://example.test/pr/42', headSha: 'f'.repeat(40), merged: false, mergeRequested: true, mergeStatus: 'blocked' },
  worktree: { path: 'D:/wt/task-full', branch: 'aiws/task-full', mainBranch: 'main', repositoryPath: 'D:/repos/örnek', gitDirectory: 'D:/repos/örnek/.git/worktrees/x', gitCommonDirectory: 'D:/repos/örnek/.git', mergedSha: 'a'.repeat(40), mergeError: 'conflict', mergeRequested: false, cleanedAt: at(22), cleanupError: 'busy', cleanupWarning: 'kept', sourceBranch: 'feature/x' },
  queueReason: 'waiting for slot', freshStart: true,
  queuedContinuation: { instruction: 'Devam et', confirmationRequired: false, mergeRecovery: true, queuedAt: at(23), awaitingSlot: true, allowHistoryFallback: false, openSession: true },
  externalDependency: false, preferNativeTerminal: true,
  historyResume: { sourceId: 'claude:abc', sessionId: 'session_1', provider: 'claude', initialMessage: 'Merhaba', recorded: true },
  handoffRequest: { runId: 'run_full', provider: 'claude', agentName: 'İnceleyici', reason: 'usage limit', detectedAt: at(24), resetsAt: at(30), resumeAt: at(31) },
  sessions: [
    { runId: 'run_full', provider: 'claude', sessionId: 'session_1', agentId: null, agentName: 'claude', model: 'opus', source: 'provider', recordedAt: at(25) },
    { runId: 'run_full', provider: 'codex', sessionId: 'session_2', agentId: 'agent_reviewer', agentName: 'İnceleyici', source: 'agent', recordedAt: at(26) },
  ],
  sessionContinuation: false,
  historyTransfer: { sourceTaskId: 'task_min', transcript: `Önceki konuşma\n${TURKISH}`, warnings: ['eksik', 'kısaltıldı'] },
  conversationContext: `Bağlam ${'ç'.repeat(183_000)}`,
  forkedFromTaskId: 'task_min',
  externalHistory: { sourceId: 'codex:x', provider: 'codex', sessionId: 'session_3', importedAt: at(27), status: 'completed', syncedStatus: 'done' },
  dependsOn: ['task_min', 'task_gone'], autoStart: true, currentRunId: 'run_full', scheduledAt: at(40),
  usageTrigger: { provider: 'claude', window: 'five_hour', windowMinutes: 300, withinMinutes: 15, mode: 'reset', resetsAt: at(45) },
  pluginData: {
    'example-plugin': { text: 'değer', count: 3, ratio: 0.25, on: true, off: false, nothing: null, list: ['a', 1, true, null], map: { a: 'b', n: 2 }, emptyList: [], emptyMap: {} },
    'empty-plugin': {},
  },
  scheduleId: 'schedule_daily', scheduledFor: at(39), remoteInstructions: ['Lütfen test ekle', ''],
  triggeredBy: { host: 'github', hostName: 'GitHub', account: 'octo', userId: 'user_1', name: 'Octo Kedi' },
  workItem: { number: 101, url: 'https://example.test/i/101', remoteId: 'I_1', boardItemId: 'PVTI_1', updatedAt: at(28), lastSyncedAt: at(29), baseline: { title: 'Eski başlık', description: '', status: 'ready', labels: ['hata'], milestone: null } },
  createdAt: at(17), updatedAt: at(18),
};
/** Only the required fields; agentId absent (not null), every list absent. */
export const minimalTask: Task = { id: 'task_min', projectId: 'project_min', title: '', description: '', status: 'backlog', priority: 2, provider: 'codex', dependsOn: [], autoStart: false, currentRunId: null, createdAt: at(19), updatedAt: at(19) };
/** Present but empty lists and maps, false and zero values, and a work item without a baseline. */
export const emptyTask: Task = {
  ...minimalTask, id: 'task_empty', projectId: 'project_full', tags: [], skillIds: [], attachedFiles: [], requestedActions: [], sessions: [], remoteInstructions: [], pluginData: {},
  autoMerge: true, workflowId: 'workflow_1', queueOrder: 0, priority: 0, agentId: 'agent_min', workItem: { number: 5, baseline: { title: 't', description: 'd', status: 'done', labels: [] } },
  workflowProgress: { definition: globalWorkflow, stepIndex: 0, status: 'completed' }, historyTransfer: { sourceTaskId: 'task_min', transcript: '', warnings: [] }, conversationContext: '',
};

const snapshotAgent: AgentDefinition = agent;
/** A finished run with a snapshot of an agent with skills, a directory of agents, usage and a hand-off. */
export const fullRun: RunRecord = {
  id: 'run_full', taskId: 'task_full', status: 'completed', provider: 'claude', startedAt: at(30), finishedAt: at(35), exitCode: 0,
  workspacePath: 'D:/wt/task-full', executionMode: 'native', sessionId: 'session_1', pid: 4242, pendingCommands: ['continue', 'Ön test'], continuation: 2,
  historyResume: { sourceId: 'claude:abc', sessionId: 'session_1', provider: 'claude', initialMessage: '' },
  executionSnapshot: {
    agent: snapshotAgent, skills: [skill, { ...skill, id: 'skill_2', files: [] }], provider: 'claude', model: 'opus', reasoningEffort: 'high', account: 'work',
    command: { executable: 'claude', args: ['--print', '--verbose'] }, instructions: TURKISH, context: 'x'.repeat(198_000), task: { title: 'Görev', description: 'Açıklama' },
    createdAt: at(30), terminalMode: 'pty',
    directory: [{ id: 'agent_reviewer', name: 'İnceleyici', provider: 'claude', description: '', capabilities: ['review'] }, { id: 'agent_min', name: 'Min', provider: 'command', description: 'd' }],
  },
  skillsDirectory: 'D:/skills', terminalMode: 'pty', inputDirectory: 'D:/in', cols: 120, rows: 40, terminalLength: 123_456,
  terminalResizes: [{ offset: 0, cols: 100, rows: 30 }, { offset: 5000, cols: 120, rows: 40 }],
  activeMs: 300_000, lastResumedAt: at(31), lastActivityAt: at(34), stageIndex: 1, workflowId: 'workflow_1', reply: `Bitti. ${TURKISH}`,
  executionInfo: { model: 'opus', reasoningEffort: 'high', modelSource: 'reported', branch: 'aiws/task-full', detached: false, worktreePath: 'D:/wt/task-full', cwd: 'D:/wt/task-full' },
  usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 50_000, cacheWriteTokens: 0, totalTokens: 51_200, costUsd: 0.4125, recordedAt: at(35) },
  credentialSource: { teamId: 'team_1', source: 'installation' }, pullRequest: { number: 42 },
  triggeredBy: { host: 'github', hostName: 'GitHub', account: 'octo' },
  handoff: { fromRunId: 'run_old', fromProvider: 'codex', fromAgentName: 'codex', mode: 'transcript', reason: 'limit', summaryModel: 'haiku' },
};
/** A run still going: no finish, no exit code, a snapshot without an agent, and an empty execution info. */
export const liveRun: RunRecord = {
  id: 'run_live', taskId: 'task_min', status: 'running', provider: 'codex', startedAt: at(36), finishedAt: null, exitCode: null, executionMode: 'docker', pendingCommands: [], continuation: 0,
  executionSnapshot: { agent: null, skills: [], provider: 'codex', instructions: '', context: '', task: { title: '', description: '' }, createdAt: at(36), directory: [] },
  executionInfo: {}, usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, costUsd: null, recordedAt: at(36) }, terminalResizes: [],
};
/** A project terminal: no task (an empty taskId), a project and a terminal kind. */
export const terminal: RunRecord = {
  id: 'shell_1', taskId: '', projectId: 'project_full', terminalKind: 'script', title: 'Test', scriptId: 'script_1', scriptArgs: '--watch', account: 'work', resumeSessionId: 'session_9',
  status: 'interrupted', provider: 'command', startedAt: at(37), finishedAt: at(38), exitCode: 130, executionMode: 'native', pendingCommands: [], continuation: 0, cols: 80, rows: 24, terminalLength: 10, workspacePath: 'D:/repos/örnek',
};

export const question: Question = {
  id: 'question_1', runId: 'run_full', taskId: 'task_full', kind: 'approval', source: 'terminal', text: 'Devam edilsin mi?', answer: 'Evet', status: 'answered', createdAt: at(32), answeredAt: at(33),
  prompt: { title: 'İzin', question: 'Komut çalıştırılsın mı?', context: ['rm -rf build', ''], command: 'rm -rf build', options: [{ label: 'Evet', selected: true }, { label: 'Hayır', selected: false }] },
};
export const pendingQuestion: Question = { id: 'question_2', runId: 'run_live', taskId: 'task_min', text: 'Hangisi?', answer: null, status: 'pending', createdAt: at(37), answeredAt: null };

export const plannerMessages: PlannerMessage[] = [
  { id: 'planner_1', projectId: 'project_full', role: 'user', text: 'Planla', createdAt: at(40) },
  { id: 'planner_2', projectId: 'project_full', role: 'assistant', text: 'Görevler hazır.', createdAt: at(41), taskIds: ['task_full', 'task_min'] },
  { id: 'planner_3', projectId: 'project_full', role: 'system', text: '', createdAt: at(42), taskIds: [] },
];

const template: TaskSchedule['task'] = { title: 'Günlük', description: '', agentId: null, skillIds: [], tags: [], priority: 2, workflowId: null, autoMerge: null };
const schedule = (id: string, recurrence: TaskSchedule['recurrence'], extra: Partial<TaskSchedule> = {}): TaskSchedule => ({
  id, projectId: 'project_full', name: `Takvim ${id}`, description: '', enabled: true, recurrence, timezone: 'Europe/Istanbul', startAt: at(0), endAt: null, maxRuns: null,
  overlap: 'skip', catchUp: 'once', task: template, nextRunAt: null, lastRunAt: null, lastTaskId: null, runCount: 0, revision: 1, createdAt: at(0), updatedAt: at(0), ...extra,
});
export const schedules: TaskSchedule[] = [
  schedule('schedule_once', { kind: 'once', at: at(50) }),
  schedule('schedule_interval', { kind: 'interval', every: 90, unit: 'minutes' }, { endAt: at(59), maxRuns: 10, enabled: false }),
  schedule('schedule_daily', { kind: 'daily', times: ['09:00', '17:30'], weekdays: [1, 2, 3, 4, 5] }, {
    nextRunAt: at(55), lastRunAt: at(54), lastTaskId: 'task_full', runCount: 4, lastOutcome: { at: at(54), status: 'created', message: 'Oluşturuldu', taskId: 'task_full', occurrence: at(54) },
    task: { title: 'Rapor', description: 'Günlük rapor', agentId: 'agent_reviewer', provider: 'claude', model: 'opus', reasoningEffort: 'low', command: { executable: 'x', args: ['--a'] }, skillIds: ['skill_1'], tags: ['ai'], priority: 3, terminalMode: 'stream', preferNativeTerminal: false, workflowId: 'workflow_1', autoMerge: true, baseBranch: 'main' },
  }),
  schedule('schedule_monthly', { kind: 'monthly', times: ['08:00'], days: [1, 15, -1] }, { lastOutcome: { at: at(53), status: 'skipped', message: '' } }),
  schedule('schedule_daily_every_day', { kind: 'daily', times: [], weekdays: [] }),
  schedule('schedule_cron', { kind: 'cron', expression: '*/5 * * * 1-5' }),
];

/** Events with every data shape: none, null, empty, typed keys, a trigger, a free-form tail and a known key of another type. */
export const events: ControlEvent[] = [
  { id: 'event_1', runId: 'run_full', taskId: 'task_full', type: 'stdout', message: TURKISH, createdAt: at(30) },
  { id: 'event_2', runId: null, taskId: null, type: 'github.sync', message: 'Synchronized.', data: { projectId: 'project_full' }, createdAt: at(31) },
  { id: 'event_3', runId: null, taskId: 'task_full', type: 'github.intake', message: 'Ready', data: { projectId: 'project_full', url: 'https://example.test/i/1', reason: 'label', triggeredBy: { host: 'github', hostName: 'GitHub', account: 'octo', userId: 'user_1' } }, createdAt: at(32) },
  { id: 'event_4', runId: null, taskId: null, type: 'onboarding.done', message: 'Onboarded', data: { jobId: 'job_1', host: 'github', counts: { created: 2, skipped: 1, failed: 0 } }, createdAt: at(33) },
  { id: 'event_5', runId: 'run_full', taskId: 'task_full', type: 'transfer.result', message: 'Applied', data: { base: 'a1', head: 'b2', commits: 3, issueNumber: 7, projectId: 5, list: ['x', 2], flag: true, none: null }, createdAt: at(34) },
  { id: 'event_6', runId: null, taskId: null, type: 'x', message: '', data: null, createdAt: at(35) },
  { id: 'event_7', runId: null, taskId: null, type: 'x', message: '', data: {}, createdAt: at(36) },
  { id: 'event_8', runId: 'run_live', taskId: 'task_min', type: 'question', message: 'Q', data: { questionId: 'question_2', sha: 'c'.repeat(40), requestId: 'r', scheduleId: 's', occurrence: at(1), scope: 'org', repository: 'a/b', action: 'run', source: 'discovery' }, createdAt: at(37) },
];
export const messages: TaskMessage[] = [
  { id: 'message_1', taskId: 'task_full', runId: 'run_full', agentId: 'agent_reviewer', authorType: 'agent', authorName: 'İnceleyici', text: TURKISH, createdAt: at(30) },
  { id: 'message_2', taskId: 'task_full', runId: null, agentId: null, authorType: 'user', authorName: 'You', text: '', createdAt: at(31) },
  { id: 'message_3', taskId: 'task_min', runId: 'run_live', agentId: null, authorType: 'system', authorName: 'System', text: 'Başladı', createdAt: at(32) },
];
export const auditRecords: AuditRecord[] = [
  { id: 'audit_1', seq: 0, at: at(1), category: 'auth', type: 'auth.signin', source: 'ui', actor: { kind: 'user', name: 'Ayşe', userId: 'user_1' }, message: 'Ayşe signed in.', data: { method: 'oidc', groups: ['admins', 'dev'], claims: { email_verified: true } } },
  { id: 'audit_2', seq: 0, at: at(2), category: 'task', type: 'task.queued', source: 'code-host', actor: { kind: 'code-host', name: 'GitHub' }, message: 'Queued görev.', projectId: 'project_full', teamId: 'team_1', taskId: 'task_full' },
  { id: 'audit_3', seq: 0, at: at(3), category: 'token', type: 'token.created', source: 'api', actor: { kind: 'token', name: 'ci', tokenId: 'token_1' }, message: 'Token created.', data: { scopes: [], name: 'İzleme' } },
  { id: 'audit_4', seq: 0, at: at(4), category: 'answer', type: 'question.answered', source: 'agent', actor: { kind: 'agent', name: 'An agent', runId: 'run_full' }, message: 'Answered.' },
];

export const codeHostWatch: Record<string, CodeHostWatch> = {
  project_full: { connectedAt: at(1), issuesSince: at(2), commentsSince: at(3), seenComments: [101, 102, 9_007_199_254] },
  project_gone: { connectedAt: at(1), issuesSince: at(1), commentsSince: at(1), seenComments: [] },
};
export const ignoredWorkItems: Record<string, number[]> = { project_full: [3, 4], project_azure: [] };
export const providerModels: Record<string, ProviderModelCatalog> = {
  codex: { refreshedAt: at(5), source: 'cli', models: [{ id: 'o3', name: 'o3', profile: { speed: 2, quality: 5, cost: 4 }, efforts: ['low', 'medium', 'high'] }, { id: 'mini', efforts: [] }] },
  claude: { refreshedAt: at(6), source: 'builtin', models: [] },
};
