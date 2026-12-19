import { ControlError, type Project, type ProjectWorkspace } from '../types.js';
import { jsonObject } from '../validation.js';
import { DEFAULT_WORKSPACE_ID, newId, now, text } from './common.js';
import type { ControlContext } from './context.js';

/** Most workspaces one service keeps, and the longest workspace name. */
export const WORKSPACE_LIMIT = 100, WORKSPACE_NAME_LENGTH = 60;
const nameKey = (name: string): string => name.trim().toLocaleLowerCase();

/**
 * Workspaces group projects like virtual desktops group windows: the sidebar lists the projects of the open workspace.
 * A project names its workspace in `workspaceId`; without one it is in the default workspace, which always exists and
 * cannot be deleted. Deleting another workspace moves its projects back to the default one. Which workspace is open is
 * the interface's choice and is not kept here.
 */
export class WorkspaceCatalog {
  constructor(private readonly ctx: ControlContext) {}

  /** Creates the default workspace on the first start and returns projects of a workspace that no longer exists to it. */
  ensureDefault(): void {
    const state = this.ctx.state, workspaces = state.workspaces ??= [];
    if (!workspaces.some((workspace) => workspace.id === DEFAULT_WORKSPACE_ID)) {
      const timestamp = now();
      workspaces.unshift({ id: DEFAULT_WORKSPACE_ID, name: 'Default', default: true, createdAt: timestamp, updatedAt: timestamp });
    }
    const known = new Set(workspaces.map((workspace) => workspace.id));
    for (const project of state.projects) if (project.workspaceId !== undefined && (project.workspaceId === DEFAULT_WORKSPACE_ID || !known.has(project.workspaceId))) delete project.workspaceId;
  }
  list(): ProjectWorkspace[] { return structuredClone(this.all()); }
  /** A workspace by id, or by its name without regard to case. */
  find(ref: string): ProjectWorkspace {
    const workspaces = this.all(), key = nameKey(ref);
    const workspace = workspaces.find((item) => item.id === ref) ?? workspaces.find((item) => nameKey(item.name) === key);
    if (!workspace) throw new ControlError('Workspace not found.', 404);
    return workspace;
  }
  create(input: unknown): ProjectWorkspace {
    const workspaces = this.all();
    if (workspaces.length >= WORKSPACE_LIMIT) throw new ControlError(`There can be at most ${WORKSPACE_LIMIT} workspaces.`, 409);
    const timestamp = now(), workspace: ProjectWorkspace = { id: newId('workspace'), name: this.name(jsonObject(input).name), createdAt: timestamp, updatedAt: timestamp };
    workspaces.push(workspace); this.ctx.changed({});
    return structuredClone(workspace);
  }
  rename(ref: string, input: unknown): ProjectWorkspace {
    const workspace = this.find(ref), name = this.name(jsonObject(input).name, workspace.id);
    if (name !== workspace.name) { workspace.name = name; workspace.updatedAt = now(); this.ctx.changed({}); }
    return structuredClone(workspace);
  }
  /** Deletes a workspace; its projects return to the default workspace. */
  delete(ref: string): { movedProjectIds: string[] } {
    const workspace = this.find(ref);
    if (workspace.default) throw new ControlError('The default workspace cannot be deleted.', 409);
    const moved = this.ctx.state.projects.filter((project) => project.workspaceId === workspace.id), timestamp = now();
    for (const project of moved) { delete project.workspaceId; project.updatedAt = timestamp; }
    this.ctx.state.workspaces = this.all().filter((item) => item !== workspace);
    this.ctx.changed({ projects: moved });
    return { movedProjectIds: moved.map((project) => project.id) };
  }
  /** Moves the listed projects to the workspace; the general workspace is in every workspace and never moves. */
  moveProjects(ref: string, input: unknown): Project[] {
    const workspace = this.find(ref), value = jsonObject(input);
    if (!Array.isArray(value.projectIds) || !value.projectIds.length || value.projectIds.length > 1000 || value.projectIds.some((id) => typeof id !== 'string')) throw new ControlError('projectIds must be a list of project IDs.');
    const projects = [...new Set(value.projectIds as string[])].map((id) => this.ctx.project(id));
    if (projects.some((project) => project.general)) throw new ControlError('The general workspace is shown in every workspace and cannot be moved.', 409);
    const timestamp = now(), moved = projects.filter((project) => !this.holds(workspace, project));
    for (const project of moved) { if (workspace.default) delete project.workspaceId; else project.workspaceId = workspace.id; project.updatedAt = timestamp; }
    if (moved.length) this.ctx.changed({ projects: moved });
    return structuredClone(projects);
  }
  /** Whether the project is listed in the workspace. */
  holds(workspace: ProjectWorkspace, project: Project): boolean { return (project.workspaceId ?? DEFAULT_WORKSPACE_ID) === workspace.id; }
  /** The workspace a new project is created in: `value` names one by id or name; absent, empty or the default one is the default. */
  projectWorkspace(value: unknown): string | undefined {
    if (value === undefined || value === null || value === '') return undefined;
    const workspace = this.find(text(value, 'workspaceId', 200));
    return workspace.default ? undefined : workspace.id;
  }
  private all(): ProjectWorkspace[] { return this.ctx.state.workspaces ??= []; }
  /** A trimmed name no other workspace has, without regard to case. */
  private name(value: unknown, id?: string): string {
    const name = text(value, 'name', 200).trim();
    if (!name || name.length > WORKSPACE_NAME_LENGTH) throw new ControlError(`Workspace name must be 1 to ${WORKSPACE_NAME_LENGTH} characters.`);
    if (this.all().some((item) => item.id !== id && nameKey(item.name) === nameKey(name))) throw new ControlError('A workspace with this name already exists.', 409);
    return name;
  }
}
