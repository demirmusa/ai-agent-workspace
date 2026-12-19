/** Service data outside the records: the provider model catalogs and the unsaved new-task drafts. */
import type { ModelProfile, ProviderModel, ProviderModelCatalog } from '../../types.js';
import type { TaskDraft } from '../../task-draft.js';
import { aggregate, integer, list, struct, text } from '../mapping.js';

/** Models last read from each provider (`ControlState.providerModels`), keyed by provider. */
export const providerCatalogs = aggregate<ProviderModelCatalog>({
  table: 'provider_catalogs', owner: 'provider', prefix: 'provider_catalog', key: { column: 'provider' }, order: 'position',
  fields: {
    models: list(struct<ProviderModel>({
      id: text('model_id'), name: text().optional(),
      profile: struct<ModelProfile>({ speed: integer(), quality: integer(), cost: integer() }).optional(),
      efforts: list(text('effort')).optional(),
    })),
    refreshedAt: text(), source: text(),
  },
});

/** A person's draft by owner: the signed-in person's id, or '' in single-user mode. */
export const taskDrafts = aggregate<TaskDraft>({
  table: 'task_drafts', owner: 'owner', prefix: 'task_draft', key: { column: 'owner' }, order: 'position',
  fields: { projectId: text().nullable(), title: text(), description: text(), updatedAt: text() },
});
