/** The agent, skill and workflow catalogs. */
import type { AgentDefinition, SkillDefinition, WorkflowDefinition } from '../../types.js';
import { aggregate } from '../mapping.js';
import { agentFields, skillFields, workflowFields } from './shared.js';

export const agents = aggregate<AgentDefinition>({
  table: 'agents', owner: 'agent_id', prefix: 'agent', key: { field: 'id' }, order: 'position', fields: agentFields,
  indexes: [{ name: 'agent_skill_ids_skill', table: 'agent_skill_ids', columns: ['skill_id'] }],
});

export const skills = aggregate<SkillDefinition>({ table: 'skills', owner: 'skill_id', prefix: 'skill', key: { field: 'id' }, order: 'position', fields: skillFields });

/** A project's workflow goes with its project; a global one has no project. */
export const workflows = aggregate<WorkflowDefinition>({
  table: 'workflows', owner: 'workflow_id', prefix: 'workflow', key: { field: 'id' }, order: 'position',
  fields: { ...workflowFields, projectId: workflowFields.projectId.references('projects') },
  indexes: [{ name: 'workflows_project', columns: ['project_id'], where: 'project_id IS NOT NULL' }],
});
