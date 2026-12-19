import { aiProviders } from '../ai-providers/index.js';
import { executionBackends } from '../execution-backends/index.js';
import { validateWorkerImage, validateWorkerImages, validateWorkerResources } from '../execution-backends/worker.js';
import { addedWithCustomProviders, validateAutoModeProviders, validateAddedProviders, validateCustomProviders, validateModelPreferences, validateProviderArgs, validateUsageFooter } from '../provider-args.js';
import { validateModelAutoMerge } from '../provider-settings.js';
import { CHANGE_DETECTION_MODES, ControlError, DEFAULT_CHANGE_DETECTION, DEFAULT_REVIEW_SLOT, DEFAULT_TASK_MERGE_MODE, type ControlSettings, type Project, type ReviewSlotMode } from '../types.js';
import { jsonObject } from '../validation.js';
import { MAX_AUDIT_RETENTION_DAYS } from '../audit-log.js';
import { validateRepositoryDiscovery } from '../repository-onboarding.js';
import type { ControlContext } from './context.js';

export const isTaskMergeMode = (value: unknown): value is NonNullable<Project['taskMergeMode']> => value === 'branch' || value === 'pull-request';
export const isReviewSlotMode = (value: unknown): value is ReviewSlotMode => value === 'keep' || value === 'release';

/** Global control settings, and the tasks a stopped system lets finish their current work. */
export class SettingsManager {
  /** Tasks that were working when the system stopped; their workflow may still advance. */
  private drainingTasks = new Set<string>();
  constructor(private readonly ctx: ControlContext, private readonly refreshInheritedProviders: () => void) {}

  draining(taskId: string): boolean { return this.drainingTasks.has(taskId); }
  /** Some stopped-system task still finishes its workflow. */
  workflowDraining(): boolean { return this.ctx.state.tasks.some((task) => this.drainingTasks.has(task.id) && task.workflowProgress?.status === 'running'); }
  update(input: unknown): ControlSettings {
    const current = this.ctx.state.settings, value = jsonObject(input); const settings = { ...current, ...value };
    if (typeof settings.systemEnabled !== 'boolean') throw new ControlError('systemEnabled must be a boolean.');
    if (!aiProviders.has(settings.defaultProvider)) throw new ControlError(`Invalid defaultProvider. Choose ${aiProviders.names('or', 'id')}.`);
    if (!executionBackends.has(settings.executionMode)) throw new ControlError(`Invalid executionMode. Choose ${executionBackends.names()}.`);
    executionBackends.concurrencyLimit(settings.maxConcurrent, settings.executionMode, 'maxConcurrent');
    const dockerImage = validateWorkerImage(settings.dockerImage, 'dockerImage'), worker = validateWorkerResources(value.worker, current.worker), workerImages = validateWorkerImages(settings.workerImages ?? []);
    if (!Number.isInteger(settings.autoSyncSeconds) || settings.autoSyncSeconds < 0 || settings.autoSyncSeconds > 3600) throw new ControlError('autoSyncSeconds must be 0 to 3600.');
    if (settings.autoSyncSeconds > 0 && settings.autoSyncSeconds < 10) throw new ControlError('Automatic sync must be at least 10 seconds apart.');
    if (settings.changeDetection !== undefined && !CHANGE_DETECTION_MODES.includes(settings.changeDetection)) throw new ControlError(`changeDetection must be ${CHANGE_DETECTION_MODES.join(', ')}.`);
    if ('useWorktree' in value || 'mainBranch' in value) throw new ControlError('Worktree settings belong to a project.');
    if (settings.taskMergeMode !== undefined && !isTaskMergeMode(settings.taskMergeMode)) throw new ControlError('Invalid taskMergeMode.');
    if (settings.reviewSlot !== undefined && !isReviewSlotMode(settings.reviewSlot)) throw new ControlError('reviewSlot must be keep or release.');
    const providerArgs = validateProviderArgs(value.providerArgs, current.providerArgs);
    const autoModeProviders = validateAutoModeProviders(settings.autoModeProviders ?? []);
    const customProviders = validateCustomProviders(settings.customProviders ?? []);
    const addedProviders = validateAddedProviders(addedWithCustomProviders(value.addedProviders, current, customProviders), customProviders);
    const modelPreferences = validateModelPreferences(value, current);
    const modelAutoMerge = validateModelAutoMerge(settings.modelAutoMerge ?? {});
    if (!addedProviders.includes(settings.defaultProvider)) throw new ControlError(`The default provider ${settings.defaultProvider} cannot be removed. Add it, or choose another default provider first.`);
    if (typeof settings.agentTrigger !== 'string' || !/^\S{2,40}$/.test(settings.agentTrigger)) throw new ControlError('agentTrigger must be 2 to 40 characters without spaces, for example /ai.');
    if (typeof settings.systemPrompt !== 'string' || settings.systemPrompt.length > 100_000) throw new ControlError('systemPrompt must be text of at most 100000 characters.');
    if (!aiProviders.has(settings.voiceProvider) || !aiProviders.require(settings.voiceProvider).voice) throw new ControlError(`Invalid voiceProvider. Choose ${aiProviders.list().filter((provider) => provider.voice).map((provider) => provider.id).join(', ')}.`);
    if (typeof settings.terminalGpu !== 'boolean') throw new ControlError('terminalGpu must be a boolean.');
    if (!Number.isInteger(settings.replayRetentionDays) || settings.replayRetentionDays < 0 || settings.replayRetentionDays > 3650) throw new ControlError('replayRetentionDays must be a whole number of days from 0 to 3650.');
    if (!Number.isInteger(settings.auditRetentionDays) || settings.auditRetentionDays < 0 || settings.auditRetentionDays > MAX_AUDIT_RETENTION_DAYS) throw new ControlError(`auditRetentionDays must be a whole number of days from 0 to ${MAX_AUDIT_RETENTION_DAYS}.`);
    if (settings.controllerClaims !== undefined && typeof settings.controllerClaims !== 'boolean') throw new ControlError('controllerClaims must be a boolean.');
    const repositoryDiscovery = value.repositoryDiscovery === undefined ? current.repositoryDiscovery : validateRepositoryDiscovery(value.repositoryDiscovery);
    if (current.systemEnabled && !settings.systemEnabled) this.drainingTasks = new Set(this.ctx.state.runs.filter((run) => this.ctx.busy(run)).map((run) => run.taskId));
    else if (settings.systemEnabled) this.drainingTasks.clear();
    this.ctx.state.settings = { taskMergeMode: settings.taskMergeMode ?? DEFAULT_TASK_MERGE_MODE, systemEnabled: settings.systemEnabled, defaultProvider: settings.defaultProvider, maxConcurrent: settings.maxConcurrent, reviewSlot: settings.reviewSlot ?? DEFAULT_REVIEW_SLOT, executionMode: settings.executionMode, dockerImage, worker, workerImages, autoSyncSeconds: settings.autoSyncSeconds, changeDetection: settings.changeDetection ?? DEFAULT_CHANGE_DETECTION, providerArgs, addedProviders, autoModeProviders, customProviders, ...modelPreferences, modelAutoMerge, agentTrigger: settings.agentTrigger, systemPrompt: settings.systemPrompt.trim(), voiceProvider: settings.voiceProvider, usageFooter: validateUsageFooter(settings.usageFooter), terminalGpu: settings.terminalGpu, replayRetentionDays: settings.replayRetentionDays, auditRetentionDays: settings.auditRetentionDays, ...(settings.controllerClaims ? { controllerClaims: true } : {}), ...(repositoryDiscovery ? { repositoryDiscovery } : {}) };
    this.refreshInheritedProviders();
    this.ctx.changed(); return structuredClone(this.ctx.state.settings);
  }
}
