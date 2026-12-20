import { mkdirSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { validateHandoffMode } from '../agent-handoff.js';
import type { CodeHostProvider, CodeHosts } from '../code-hosts.js';
import { canonicalTags, labelKey, mergeLabels, validateLabel, validateLabels } from '../labels.js';
import { unlinkMilestones } from '../milestones.js';
import { cloneFolderName, cloneSource, ProjectCloner } from '../project-clone.js';
import { executionBackends } from '../execution-backends/index.js';
import { validateProjectWorker } from '../execution-backends/worker.js';
import { validateProjectProviderSettings } from '../provider-settings.js';
import { validateRunScripts } from '../run-scripts.js';
import { ControlError, type Project, type ProjectLabel, type Task } from '../types.js';
import { jsonObject } from '../validation.js';
import { validateBranch } from '../workspace.js';
import { repositoryBranches, validateMainBranch } from '../worktrees.js';
import { isRepository } from '../workspace.js';
import { GENERAL_WORKSPACE_ID, newId, now, text } from './common.js';
import type { ControlContext } from './context.js';
import { isReviewSlotMode, isTaskMergeMode } from './settings.js';

export interface ProjectDependencies {
  /** Labels are read from or written to a project's code host only while its plugin is on. */
  codeHosts: CodeHosts;
  /** Project terminals still open; a project with any cannot be deleted. */
  openTerminals(projectId: string): number;
  /** A code host synchronization of the project is running. */
  syncing(projectId: string): boolean;
  /** Validates and deletes every task of a project, or throws without deleting any. */
  deleteTasks(projectId: string): void;
  /** Removes the project's schedules and other records kept by other parts of the service. */
  forget(projectId: string): void;
  /** The project's code host connection changed or was removed (`before` null: a project created with one; `after` null also when the project is deleted). */
  connectionChanged(before: Project | null, after: Project | null): void;
  refreshInheritedProviders(projectId: string): void;
  /** The managed folder repositories cloned by URL go to (ControlServiceOptions.projectsRoot). */
  projectsRoot(): string;
  /** The workspace a new project's `workspaceId` names (service/workspaces.ts); undefined is the default workspace. */
  workspace(value: unknown): string | undefined;
}

/** Projects and the general workspace: their settings, order and labels. */
export class ProjectManager {
  private readonly cloner: ProjectCloner;
  constructor(private readonly ctx: ControlContext, private readonly deps: ProjectDependencies) { this.cloner = new ProjectCloner(() => deps.projectsRoot(), deps.codeHosts.gitAuth); }

  /**
   * The general workspace is a folder in the control data directory: no repository, no Git,
   * no code host. It follows the data directory if that moves.
   */
  ensureGeneralWorkspace(): void {
    const repositoryPath = join(this.ctx.store.directory, 'workspace');
    mkdirSync(repositoryPath, { recursive: true, mode: 0o700 });
    const existing = this.ctx.state.generalWorkspace, timestamp = now();
    if (existing) { if (existing.repositoryPath !== repositoryPath) { existing.repositoryPath = repositoryPath; existing.updatedAt = timestamp; } return; }
    this.ctx.state.generalWorkspace = { id: GENERAL_WORKSPACE_ID, name: 'Genel çalışma alanı', description: 'Projelerden bağımsız, zamanlanmış ve tekrarlanan işler için ortak çalışma alanı.', repositoryPath, connection: null, general: true,
      defaultBranch: 'main', useWorktree: false, mainBranch: 'main', labels: [], runScripts: [], systemPrompt: '', autoMerge: false, createdAt: timestamp, updatedAt: timestamp };
  }
  /** Creates a project in the workspace `workspaceId` names, else in the default workspace. */
  create(input: unknown): Project {
    const value = jsonObject(input), workspaceId = this.deps.workspace(value.workspaceId);
    const project: Project = { id: newId('project'), ...this.validate(value), ...(workspaceId ? { workspaceId } : {}), createdAt: now(), updatedAt: now() };
    this.ctx.state.projects.push(project); this.ctx.changed({});
    this.ctx.background(this.deps.codeHosts.warmGitAuth([project.repositoryPath]));
    if (project.connection) this.deps.connectionChanged(null, project);
    return structuredClone(project);
  }
  /**
   * Clones `clone.url` into a new folder of the projects root (`clone.folder`, else the repository's name) with the code
   * host's Git credentials, then creates the project on it like `create`. Unless given, the main and default branch are
   * the branch the repository's HEAD names. A failed clone or project leaves no folder behind. `fieldsOf` adds fields
   * read from the clone itself (bulk onboarding reads its `.aiws.yml`) over the given ones; when it throws, nothing is kept.
   */
  async clone(input: unknown, fieldsOf?: (repositoryPath: string) => Record<string, unknown>): Promise<Project> {
    const value = jsonObject(input), clone = jsonObject(value.clone, 'clone');
    if (value.repositoryPath !== undefined) throw new ControlError('Give either repositoryPath or clone, not both.');
    // The name is checked before the slow clone; everything else is checked by create, which a failure undoes.
    if (!text(value.name, 'name', 200).trim()) throw new ControlError('Project name is required.');
    this.deps.workspace(value.workspaceId);
    const source = cloneSource(clone.url), folder = clone.folder === undefined || clone.folder === '' ? undefined : cloneFolderName(text(clone.folder, 'clone.folder', 100), true);
    const { clone: _clone, ...fields } = value;
    return await this.cloner.clone(source, folder, (repository) => {
      const given = fieldsOf ? { ...fields, ...fieldsOf(repository.path) } : fields;
      const project = this.create({ ...given, repositoryPath: repository.path,
        ...(given.mainBranch === undefined && repository.headExists ? { mainBranch: repository.head } : {}),
        ...(given.defaultBranch === undefined && repository.head ? { defaultBranch: repository.head } : {}) });
      this.ctx.event(null, null, 'project.clone', `Cloned ${source.url} into ${repository.path}.`, { projectId: project.id });
      return project;
    });
  }
  /** Checks project fields (the defaults of a bulk onboarding) without a folder, so a mistake fails before any slow clone. */
  checkFields(input: Record<string, unknown>): void { this.validate({ name: 'check', ...input, repositoryPath: this.ctx.store.directory, useWorktree: false }); }
  update(projectId: string, input: unknown): Project {
    const project = this.ctx.project(projectId);
    const value = this.validate(jsonObject(input), project);
    if (value.repositoryPath !== project.repositoryPath && this.ctx.records.anyTask({ projectId, ids: this.ctx.records.runs({ unfinished: true }).map((run) => run.taskId) }, (task) => this.ctx.running(task))) throw new ControlError('Stop project runs before changing its repository path.', 409);
    const disconnected = JSON.stringify(project.connection) !== JSON.stringify(value.connection);
    if (disconnected && this.deps.syncing(projectId)) throw new ControlError('Wait for synchronization before changing the code host connection.', 409);
    if (value.repositoryPath !== project.repositoryPath) this.ctx.background(this.deps.codeHosts.warmGitAuth([value.repositoryPath]));
    const before = disconnected ? structuredClone(project) : undefined;
    Object.assign(project, value, { updatedAt: now() });
    if (value.maxConcurrent === undefined) delete project.maxConcurrent;
    if (value.reviewSlot === undefined) delete project.reviewSlot;
    if (value.worker === undefined) delete project.worker;
    if (!value.autoStartWorkItems) delete project.autoStartWorkItems;
    if (!value.linkedUsersOnly) delete project.linkedUsersOnly;
    if (value.autoStartLabel === undefined) delete project.autoStartLabel;
    // Marked before the task query below, which reads the database (work-records.ts).
    this.ctx.store.scheduleSave({ projects: [project] });
    this.deps.refreshInheritedProviders(projectId);
    const unlinked = disconnected ? this.ctx.records.tasks({ projectId, withField: 'workItem' }) : [];
    if (disconnected) {
      for (const task of unlinked) delete task.workItem;
      unlinkMilestones(project);
      if (this.ctx.state.ignoredWorkItems) delete this.ctx.state.ignoredWorkItems[projectId];
      if (this.ctx.state.codeHostWatch) delete this.ctx.state.codeHostWatch[projectId];
      this.deps.connectionChanged(before!, project);
    }
    this.ctx.changed({ projects: [project], tasks: unlinked }); return structuredClone(project);
  }
  /** Moves a project to a team; `undefined` is the default team. Only the user and team directory calls it, after its checks. */
  setTeam(projectId: string, teamId: string | undefined): Project {
    const project = this.ctx.project(projectId);
    if (teamId) project.teamId = teamId; else delete project.teamId;
    project.updatedAt = now(); this.ctx.changed({ projects: [project] }); return structuredClone(project);
  }
  /** Stores the projects in the given order; projects missing from the list keep their relative order after it. */
  reorder(input: unknown): Project[] {
    const value = jsonObject(input);
    if (!Array.isArray(value.projectIds) || value.projectIds.length > 1000 || value.projectIds.some((id) => typeof id !== 'string')) throw new ControlError('projectIds must be a list of project IDs.');
    const ids = [...new Set(value.projectIds as string[])], projects = this.ctx.state.projects, known = new Set(projects.map((project) => project.id));
    if (ids.some((id) => !known.has(id))) throw new ControlError('Unknown project in projectIds.', 404);
    const rank = new Map(ids.map((id, index) => [id, index]));
    projects.sort((a, b) => (rank.get(a.id) ?? ids.length) - (rank.get(b.id) ?? ids.length));
    this.ctx.changed({}); return structuredClone(projects);
  }
  delete(projectId: string): void {
    if (this.ctx.project(projectId).general) throw new ControlError('The general workspace cannot be deleted.', 409);
    if (this.deps.openTerminals(projectId)) throw new ControlError('Close project terminals before deleting the project.', 409);
    if (this.deps.syncing(projectId)) throw new ControlError('Wait for project synchronization before deleting it.', 409);
    this.deps.deleteTasks(projectId);
    this.deps.connectionChanged(structuredClone(this.ctx.project(projectId)), null);
    const state = this.ctx.state;
    state.projects = state.projects.filter((project) => project.id !== projectId);
    state.workflows = state.workflows.filter((workflow) => workflow.projectId !== projectId);
    state.plannerMessages = state.plannerMessages.filter((message) => message.projectId !== projectId);
    if (state.ignoredWorkItems) delete state.ignoredWorkItems[projectId];
    if (state.codeHostWatch) delete state.codeHostWatch[projectId];
    this.deps.forget(projectId);
    // Its tasks left with their journal entries: clients take the whole journal again. Rare, so the save compares everything.
    this.ctx.changed({ full: true });
  }
  /**
   * Replaces a project's labels. `previousName` renames a label; tasks follow renames
   * and lose labels that were removed. Code host repository labels change only on export.
   */
  setLabels(projectId: string, input: unknown): Project {
    const project = this.ctx.project(projectId), value = jsonObject(input);
    if (!Array.isArray(value.labels)) throw new ControlError('labels must be an array.');
    const renames = new Map<string, string>();
    for (const entry of value.labels) {
      const previousName = entry && typeof entry === 'object' ? (entry as Record<string, unknown>).previousName : undefined;
      if (previousName !== undefined && (typeof previousName !== 'string' || previousName.length > 100)) throw new ControlError('previousName must be text.');
      if (previousName) renames.set(labelKey(previousName), validateLabel(entry).name);
    }
    const labels = validateLabels(value.labels.map((entry: unknown) => { const { previousName: _previous, ...label } = jsonObject(entry); return label; }));
    const kept = new Set(labels.map((label) => labelKey(label.name))), known = new Set((project.labels ?? []).map((label) => labelKey(label.name)));
    const retagged: Task[] = [];
    for (const task of this.ctx.records.tasks({ projectId }).filter((item) => item.tags?.length)) {
      const tags = canonicalTags(task.tags!.map((tag) => renames.get(labelKey(tag)) ?? tag).filter((tag) => kept.has(labelKey(tag)) || !known.has(labelKey(tag))), labels);
      if (JSON.stringify(tags) !== JSON.stringify(task.tags)) { task.tags = tags; task.updatedAt = now(); retagged.push(task); }
    }
    project.labels = labels; project.updatedAt = now(); this.ctx.changed({ projects: [project], tasks: retagged }); return structuredClone(project);
  }
  /** The connected code host's labels; only while its plugin is on. */
  private labelHost(project: Project): CodeHostProvider & Required<Pick<CodeHostProvider, 'labels'>> {
    const host = this.deps.codeHosts.ofProject(project);
    if (!host) throw new ControlError('Project is not connected to a code host.');
    this.deps.codeHosts.requireEnabled(host);
    if (!host.labels) throw new ControlError(`${host.name} has no repository labels.`, 409);
    return host as CodeHostProvider & Required<Pick<CodeHostProvider, 'labels'>>;
  }
  /** Adds the repository's labels to the project; with `overwrite`, existing labels take the code host's color and description. */
  async importLabels(projectId: string, input: unknown = {}): Promise<{ project: Project; added: string[]; updated: string[] }> {
    const project = this.ctx.project(projectId), host = this.labelHost(project), overwrite = jsonObject(input).overwrite ?? true;
    if (typeof overwrite !== 'boolean') throw new ControlError('overwrite must be boolean.');
    const remote = await host.labels.list(project);
    const merged = mergeLabels(project.labels ?? [], remote, overwrite);
    project.labels = merged.labels; project.updatedAt = now();
    this.ctx.event(null, null, `${host.id}.labels`, `Imported ${merged.added.length} new and ${merged.updated.length} updated labels from ${host.name}.`, { projectId });
    this.ctx.changed({ projects: [project] }); return { project: structuredClone(project), added: merged.added, updated: merged.updated };
  }
  /** Creates or updates the project's labels in the connected repository. */
  async exportLabels(projectId: string): Promise<{ created: string[]; updated: string[] }> {
    const project = this.ctx.project(projectId), host = this.labelHost(project);
    const result = await host.labels.export(project, project.labels ?? []);
    this.ctx.event(null, null, `${host.id}.labels`, `Exported labels to ${host.name}: ${result.created.length} created, ${result.updated.length} updated.`, { projectId });
    this.ctx.changed({}); return result;
  }
  /** Task tags that are not project labels yet become labels, so every tag can be colored and synchronized. */
  learnLabels(projectId: string, tags: string[]): void {
    const project = this.ctx.project(projectId), incoming: ProjectLabel[] = [];
    for (const tag of tags) { try { incoming.push(validateLabel({ name: tag })); } catch { /* Tags that cannot be labels stay plain tags. */ } }
    const merged = mergeLabels(project.labels ?? [], incoming);
    if (merged.added.length) { project.labels = merged.labels; project.updatedAt = now(); }
  }
  repositoryBranches(input: unknown): ReturnType<typeof repositoryBranches> {
    const path = text(jsonObject(input).path, 'path', 4_096);
    if (!isAbsolute(path)) throw new ControlError('path must be an absolute directory path.');
    return repositoryBranches(path);
  }
  private validate(input: Record<string, unknown>, previous?: Project): Omit<Project, 'id' | 'createdAt' | 'updatedAt'> {
    const settings = this.ctx.state.settings;
    if (previous?.general) {
      // Only the descriptive fields of the general workspace can change; its folder and Git settings are fixed.
      for (const key of ['repositoryPath', 'connection', 'useWorktree', 'mainBranch', 'defaultBranch', 'autoMerge', 'runScripts']) {
        if (input[key] !== undefined && JSON.stringify(input[key]) !== JSON.stringify((previous as unknown as Record<string, unknown>)[key])) throw new ControlError('The general workspace has a fixed folder and no Git or code host settings.', 409);
      }
      const { id: _id, createdAt: _created, updatedAt: _updated, worker: _worker, ...fixed } = previous, worker = validateProjectWorker(input.worker, previous.worker);
      const name = text(input.name, 'name', 200, previous.name).trim(); if (!name) throw new ControlError('Project name is required.');
      return { ...fixed, ...(worker ? { worker } : {}), providerSettings: input.providerSettings === undefined ? previous.providerSettings : validateProjectProviderSettings(input.providerSettings, settings, previous.providerSettings), name, description: text(input.description, 'description', 100_000, previous.description), systemPrompt: text(input.systemPrompt, 'systemPrompt', 100_000, previous.systemPrompt ?? ''), labels: input.labels === undefined ? previous.labels ?? [] : validateLabels(input.labels) };
    }
    const name = text(input.name, 'name', 200, previous?.name).trim();
    if (!name) throw new ControlError('Project name is required.');
    const repositoryPath = text(input.repositoryPath, 'repositoryPath', 4_096, previous?.repositoryPath);
    if (!isAbsolute(repositoryPath)) throw new ControlError('repositoryPath must be an absolute directory path.');
    try { if (!statSync(repositoryPath).isDirectory()) throw new Error(); } catch { throw new ControlError('repositoryPath must be an existing directory accessible to the service.'); }
    // A connection sent by a client is checked by the code host it names (or the one that can connect projects).
    let connection = previous?.connection ?? null;
    if (input.connection !== undefined) {
      const value = input.connection === null ? null : jsonObject(input.connection, 'connection');
      connection = value === null ? null : this.deps.codeHosts.forConnection(value.host).connections!.validate(value);
    }
    const taskMergeMode = input.taskMergeMode === undefined ? previous?.taskMergeMode ?? null : input.taskMergeMode;
    if (taskMergeMode !== null && !isTaskMergeMode(taskMergeMode)) throw new ControlError('Invalid taskMergeMode.');
    const autoMerge = input.autoMerge ?? previous?.autoMerge ?? false; if (typeof autoMerge !== 'boolean') throw new ControlError('autoMerge must be a boolean.');
    const mainBranch = validateMainBranch(input.mainBranch ?? previous?.mainBranch ?? 'main');
    // New projects isolate tasks in worktrees whenever the repository has the main branch.
    const useWorktree = input.useWorktree ?? previous?.useWorktree ?? (isRepository(repositoryPath) && repositoryBranches(repositoryPath).branches.includes(mainBranch));
    if (typeof useWorktree !== 'boolean') throw new ControlError('useWorktree must be boolean.');
    if ((useWorktree || input.mainBranch !== undefined) && !repositoryBranches(repositoryPath).branches.includes(mainBranch)) throw new ControlError('mainBranch must be an existing local branch.', 409);
    const maxConcurrent = input.maxConcurrent === undefined ? previous?.maxConcurrent : input.maxConcurrent === null || input.maxConcurrent === '' ? undefined : input.maxConcurrent;
    // Only a new value is checked: one set under a backend with a higher bound still counts, below the global limit.
    if (maxConcurrent !== undefined && maxConcurrent !== previous?.maxConcurrent) executionBackends.concurrencyLimit(maxConcurrent, settings.executionMode, 'Project maxConcurrent');
    const reviewSlot = input.reviewSlot === undefined ? previous?.reviewSlot : input.reviewSlot === null || input.reviewSlot === '' ? undefined : input.reviewSlot;
    if (reviewSlot !== undefined && !isReviewSlotMode(reviewSlot)) throw new ControlError('Project reviewSlot must be keep, release or null to use the global setting.');
    const defaultBranch = validateBranch(text(input.defaultBranch, 'defaultBranch', 250, previous?.defaultBranch ?? 'main'));
    const repository = realpathSync.native(resolve(repositoryPath));
    const runScripts = input.runScripts === undefined ? (previous?.runScripts ?? []) : validateRunScripts(input.runScripts, repository, previous?.runScripts);
    const labels = input.labels === undefined ? previous?.labels ?? [] : validateLabels(input.labels);
    const agentHandoffMode = input.agentHandoffMode === undefined ? previous?.agentHandoffMode ?? 'fresh' : validateHandoffMode(input.agentHandoffMode);
    const autoStartWorkItems = input.autoStartWorkItems ?? previous?.autoStartWorkItems ?? false; if (typeof autoStartWorkItems !== 'boolean') throw new ControlError('autoStartWorkItems must be a boolean.');
    const autoStartLabel = input.autoStartLabel === undefined ? previous?.autoStartLabel : input.autoStartLabel === null || input.autoStartLabel === '' ? undefined : validateLabel({ name: input.autoStartLabel }).name;
    const linkedUsersOnly = input.linkedUsersOnly ?? previous?.linkedUsersOnly ?? false; if (typeof linkedUsersOnly !== 'boolean') throw new ControlError('linkedUsersOnly must be a boolean.');
    const worker = validateProjectWorker(input.worker, previous?.worker);
    return { ...(worker ? { worker } : {}), ...(linkedUsersOnly ? { linkedUsersOnly } : {}), taskMergeMode: taskMergeMode as NonNullable<Project['taskMergeMode']> | null, providerSettings: input.providerSettings === undefined ? previous?.providerSettings : validateProjectProviderSettings(input.providerSettings, settings), defaultBranch, useWorktree, mainBranch, agentHandoffMode, ...(maxConcurrent === undefined ? {} : { maxConcurrent: maxConcurrent as number }), ...(reviewSlot === undefined ? {} : { reviewSlot }), ...(autoStartWorkItems ? { autoStartWorkItems } : {}), ...(autoStartLabel === undefined ? {} : { autoStartLabel }), runScripts, labels, name, description: text(input.description, 'description', 100_000, previous?.description ?? ''), systemPrompt: text(input.systemPrompt, 'systemPrompt', 100_000, previous?.systemPrompt ?? ''), repositoryPath: repository, connection, autoMerge };
  }
}
