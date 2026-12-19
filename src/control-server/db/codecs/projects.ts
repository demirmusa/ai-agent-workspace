/** Projects (with the general workspace as the row with `general = 1`) and the workspaces they are grouped in. */
import type { CustomProvider, MilestoneFields, Project, ProjectLabel, ProjectMilestone, ProjectWorkerSettings, ProjectWorkspace, ProviderSettings, RunScript } from '../../types.js';
import { aggregate, boolean, integer, list, map, openStruct, struct, text } from '../mapping.js';

const milestoneFields = struct<MilestoneFields>({ title: text(), description: text(), dueOn: text().nullable(), state: text() });

/** A project's overrides of the provider settings; each list and map is present only when the project overrides it. */
const providerSettings = struct<ProviderSettings>({
  defaultProvider: text().optional(),
  providerArgs: map('provider', list(text('arg')).segment('items')).optional(),
  addedProviders: list(text('provider')).optional(),
  defaultModels: map('provider', text('model')).optional(),
  disabledModels: map('provider', list(text('model')).segment('items')).optional(),
  autoModeProviders: list(text('provider')).optional(),
  customProviders: list(struct<CustomProvider>({ id: text(), name: text(), executable: text(), args: list(text('arg')) })).optional(),
  modelAutoMerge: map('provider', map('model', boolean('enabled')).segment('models')).optional(),
}).prefix('providers_').segment('providers');

export const projects = aggregate<Project>({
  table: 'projects', owner: 'project_id', prefix: 'project', key: { field: 'id' }, order: 'position',
  fields: {
    id: text(), name: text(), description: text(), repositoryPath: text(), createdAt: text(), updatedAt: text(),
    general: boolean().optional(),
    taskMergeMode: text().optional().nullable(), autoMerge: boolean().optional(), defaultBranch: text().optional(), mainBranch: text().optional(),
    useWorktree: boolean().optional(), systemPrompt: text().optional(), maxConcurrent: integer().optional(), reviewSlot: text().optional(),
    currentMilestoneId: text().optional().nullable(), agentHandoffMode: text().optional(),
    autoStartWorkItems: boolean().optional(), autoStartLabel: text().optional(), linkedUsersOnly: boolean().optional(),
    teamId: text().optional(), workspaceId: text().optional(),
    worker: struct<ProjectWorkerSettings>({
      image: text().optional(), cpuRequest: text().optional(), cpuLimit: text().optional(), memoryRequest: text().optional(), memoryLimit: text().optional(),
      pidsLimit: integer().optional(), timeoutMinutes: integer().optional(),
    }).optional(),
    providerSettings: providerSettings.optional(),
    // The host's own fields (a GitHub board, an Azure area path), any JSON values the code host plugin owns, are a value tree.
    connection: openStruct<{ host: string; repository: string }>({ host: text(), repository: text() }).nullable().inTable('project_connections', 'project_connection'),
    labels: list(struct<ProjectLabel>({ name: text(), color: text(), description: text() })).optional(),
    milestones: list(struct<ProjectMilestone>({
      id: text(), title: text(), description: text(), dueOn: text().nullable(), state: text(), createdAt: text(), updatedAt: text(), closedAt: text().optional(),
      remote: struct<NonNullable<ProjectMilestone['remote']>>({ number: integer(), url: text().optional(), baseline: milestoneFields.prefix('remote_base_') }).optional().prefix('remote_'),
    })).optional(),
    milestoneDeletions: list(integer('number')).optional(),
    runScripts: list(struct<RunScript>({ id: text(), name: text(), path: text().optional(), npmScript: text().optional(), command: text().optional(), args: text().optional(), askArgs: boolean().optional() })).optional(),
  },
});

export const workspaces = aggregate<ProjectWorkspace>({
  table: 'workspaces', owner: 'workspace_id', prefix: 'workspace', key: { field: 'id' }, order: 'position',
  fields: { id: text(), name: text(), createdAt: text(), updatedAt: text(), default: boolean('is_default').optional() },
});
