import type { CodeHostProvider, MilestoneSync } from '../code-hosts.js';
import { MILESTONE_LIMIT, milestoneKey, settleCurrentMilestone, validateMilestoneFields } from '../milestones.js';
import { ControlError, type Project, type ProjectMilestone, type Task } from '../types.js';
import { jsonObject } from '../validation.js';
import { has, newId, now } from './common.js';
import type { ControlContext } from './context.js';

/**
 * Project milestones: create, edit, close and delete them, choose the current milestone new tasks join, and move tasks
 * between milestones. Connected projects reconcile them with the code host repository on every sync.
 */
export class MilestoneManager {
  constructor(private readonly ctx: ControlContext) {}

  create(projectId: string, input: unknown): Project {
    const project = this.ctx.project(projectId), value = jsonObject(input), milestones = project.milestones ??= [];
    if (milestones.length >= MILESTONE_LIMIT) throw new ControlError(`A project can have at most ${MILESTONE_LIMIT} milestones.`);
    const fields = validateMilestoneFields(value); this.assertUniqueTitle(project, fields.title);
    const timestamp = now(), milestone: ProjectMilestone = { id: newId('milestone'), ...fields, ...(fields.state === 'closed' ? { closedAt: timestamp } : {}), createdAt: timestamp, updatedAt: timestamp };
    milestones.push(milestone);
    if (value.current === true && milestone.state === 'open') project.currentMilestoneId = milestone.id;
    return this.saved(project);
  }
  update(projectId: string, milestoneId: string, input: unknown): Project {
    const project = this.ctx.project(projectId), milestone = this.milestone(project, milestoneId), value = jsonObject(input);
    const fields = validateMilestoneFields(value, milestone); this.assertUniqueTitle(project, fields.title, milestone.id);
    if (fields.state !== milestone.state) { if (fields.state === 'closed') milestone.closedAt = now(); else delete milestone.closedAt; }
    Object.assign(milestone, fields, { updatedAt: now() });
    if (value.current === true) { if (milestone.state !== 'open') throw new ControlError('Only an open milestone can be current.'); project.currentMilestoneId = milestone.id; }
    return this.saved(project);
  }
  /** Deletes the milestone; its tasks keep going without one, as work items do when a code host milestone is deleted. */
  delete(projectId: string, milestoneId: string): Project {
    const project = this.ctx.project(projectId), milestone = this.milestone(project, milestoneId);
    project.milestones = project.milestones!.filter((entry) => entry.id !== milestoneId);
    if (milestone.remote && project.connection) project.milestoneDeletions = [...new Set([...(project.milestoneDeletions ?? []), milestone.remote.number])];
    const unlinked = this.ctx.records.tasks({ projectId, milestoneId });
    for (const task of unlinked) { delete task.milestoneId; task.updatedAt = now(); }
    if (project.currentMilestoneId === milestoneId) delete project.currentMilestoneId;
    return this.saved(project, unlinked);
  }
  /** Chooses the open milestone new tasks join; null means new tasks start without one. */
  setCurrent(projectId: string, input: unknown): Project {
    const project = this.ctx.project(projectId), value = jsonObject(input);
    if (!has(value, 'milestoneId') || (value.milestoneId !== null && typeof value.milestoneId !== 'string')) throw new ControlError('milestoneId must be a milestone ID or null.');
    if (value.milestoneId === null) project.currentMilestoneId = null;
    else { const milestone = this.milestone(project, value.milestoneId as string); if (milestone.state !== 'open') throw new ControlError('Only an open milestone can be current.'); project.currentMilestoneId = milestone.id; }
    return this.saved(project);
  }
  /** Moves tasks of the project to a milestone, or out of their milestone with null. */
  assign(projectId: string, input: unknown): { moved: number } {
    const project = this.ctx.project(projectId), value = jsonObject(input);
    if (!Array.isArray(value.taskIds) || !value.taskIds.length || value.taskIds.length > 1000 || value.taskIds.some((id) => typeof id !== 'string')) throw new ControlError('taskIds must list 1-1000 task IDs.');
    if (!has(value, 'milestoneId') || (value.milestoneId !== null && typeof value.milestoneId !== 'string')) throw new ControlError('milestoneId must be a milestone ID or null.');
    const milestoneId = value.milestoneId === null ? null : this.milestone(project, value.milestoneId as string).id;
    const tasks = (value.taskIds as string[]).map((id) => this.ctx.task(id));
    if (tasks.some((task) => task.projectId !== projectId)) throw new ControlError('Tasks must belong to the project.');
    const moved: Task[] = [];
    for (const task of tasks) {
      if ((task.milestoneId ?? null) === milestoneId) continue;
      if (milestoneId) task.milestoneId = milestoneId; else delete task.milestoneId;
      task.updatedAt = now(); moved.push(task);
    }
    if (moved.length) this.ctx.changed({ tasks: moved });
    return { moved: moved.length };
  }
  /**
   * Applies the milestones of a code host sync. Milestones edited while the sync ran keep their edits and only take the remote link;
   * ones deleted meanwhile stay deleted (on the host too, at the next sync); ones created meanwhile are kept.
   */
  applySync(project: Project, before: ProjectMilestone[], result: MilestoneSync, host: CodeHostProvider): Task[] {
    const current = project.milestones ?? [], previous = new Map(before.map((entry) => [entry.id, entry])), next: ProjectMilestone[] = [];
    const deletions = new Set((project.milestoneDeletions ?? []).filter((number) => !result.deleted.includes(number)));
    for (const synced of result.milestones) {
      const local = current.find((entry) => entry.id === synced.id);
      if (!local) { if (!previous.has(synced.id)) next.push(synced); else if (synced.remote) deletions.add(synced.remote.number); continue; }
      if (local.updatedAt !== previous.get(local.id)?.updatedAt) { if (synced.remote) local.remote = synced.remote; next.push(local); } else next.push(synced);
    }
    for (const local of current) if (!previous.has(local.id) && !next.includes(local)) next.push(local);
    project.milestones = next;
    if (deletions.size) project.milestoneDeletions = [...deletions]; else delete project.milestoneDeletions;
    const known = new Set(next.map((entry) => entry.id));
    const unlinked = this.ctx.records.tasks({ projectId: project.id }).filter((task) => task.milestoneId && !known.has(task.milestoneId));
    for (const task of unlinked) delete task.milestoneId;
    settleCurrentMilestone(project);
    for (const error of result.errors) this.ctx.event(null, null, `${host.id}.error`, `Milestone ${error}`, { projectId: project.id });
    return unlinked;
  }
  private milestone(project: Project, milestoneId: string): ProjectMilestone {
    const milestone = project.milestones?.find((entry) => entry.id === milestoneId);
    if (!milestone) throw new ControlError('Milestone not found.', 404);
    return milestone;
  }
  private assertUniqueTitle(project: Project, title: string, except?: string): void {
    if (project.milestones?.some((entry) => entry.id !== except && milestoneKey(entry.title) === milestoneKey(title))) throw new ControlError(`A milestone titled '${title}' already exists.`, 409);
  }
  private saved(project: Project, tasks: Task[] = []): Project {
    settleCurrentMilestone(project); project.updatedAt = now(); this.ctx.changed({ projects: [project], tasks }); return structuredClone(project);
  }
}
