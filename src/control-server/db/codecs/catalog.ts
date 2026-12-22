/** The skill catalog. */
import type { SkillDefinition } from '../../types.js';
import { aggregate } from '../mapping.js';
import { skillFields } from './shared.js';

export const skills = aggregate<SkillDefinition>({ table: 'skills', owner: 'skill_id', prefix: 'skill', key: { field: 'id' }, order: 'position', fields: skillFields });
