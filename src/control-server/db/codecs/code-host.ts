/**
 * What code host sync keeps per project and per polling scope: how far intake and comment polling got, the work items
 * never imported again, and the change feed's scope cursors. These are keyed by project or scope rather than records
 * with ids, and may outlive a deleted project until the service cleans them, so they have no foreign keys.
 */
import type { CodeHostWatch } from '../../types.js';
import type { StoredChangeFeed } from '../../service/code-host-changes.js';
import { aggregate, integer, list, map, struct, text } from '../mapping.js';

export const codeHostWatch = aggregate<CodeHostWatch>({
  table: 'code_host_watch', owner: 'project_id', prefix: 'code_host_watch', key: { column: 'project_id' }, order: 'position',
  fields: { connectedAt: text(), issuesSince: text(), commentsSince: text(), seenComments: list(integer('comment_id')) },
});

/** A project's work item numbers whose tasks were deleted here (`ControlState.ignoredWorkItems`). */
export interface IgnoredWorkItems { numbers: number[] }
export const ignoredWorkItems = aggregate<IgnoredWorkItems>({
  table: 'ignored_work_items', owner: 'project_id', prefix: 'ignored_work_items', key: { column: 'project_id' }, order: 'position',
  fields: { numbers: list(integer('number')) },
});

/** The one change feed record (key `CHANGE_FEED`): scope cursors and the projects still to synchronize. */
export const CHANGE_FEED = 'code-host';
export const changeFeed = aggregate<StoredChangeFeed>({
  table: 'change_feeds', owner: 'feed_id', prefix: 'change_feed', key: { column: 'id' }, order: 'position',
  fields: {
    scopes: map('scope_key', struct<StoredChangeFeed['scopes'][string]>({ cursor: text().nullable(), polledAt: integer() })),
    pending: list(text('project_id')),
  },
});
