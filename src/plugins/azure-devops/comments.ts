import type { CodeHostComment } from '../../control-server/code-hosts.js';
import { ControlError, type Project } from '../../control-server/types.js';
import { segment } from './api.js';
import { accountOf, wiqlDate, wiqlText, type AzureBoards } from './boards.js';
import { toText } from './html.js';
import { boardOf, workItemUrl } from './work-items.js';

/** Work item comments (Comments API, 7.1-preview.4): the requests and answers people write and the results AIWS posts. */
const COMMENTS_VERSION = '7.1-preview.4', REACTIONS_VERSION = '7.1-preview.1';
/** Comments written by AIWS carry this marker so polling never treats them as requests; Markdown comments keep it unseen. */
export const COMMENT_MARKER = '<!-- aiws-comment -->';
/** Work items whose comments one listing reads at most. */
const MAX_ITEMS = 200;
/** Comment pages read per work item at most. */
const MAX_PAGES = 5;

/** Comments created at or after `since` on the board's work items, oldest first. */
export async function listComments(boards: AzureBoards, project: Project, since: string): Promise<CodeHostComment[]> {
  const { connection, repository } = boardOf(project), { organization } = repository;
  // A comment changes its work item, so the work items changed since `since` are the ones with new comments.
  const ids = await boards.query(organization, repository.project, `SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = @project AND [System.WorkItemType] = ${wiqlText(connection.workItemType)} AND [System.AreaPath] UNDER ${wiqlText(connection.areaPath)} AND [System.ChangedDate] >= ${wiqlDate(since)} AND [System.CommentCount] > 0 ORDER BY [System.ChangedDate]`, MAX_ITEMS);
  const comments: CodeHostComment[] = [];
  for (const id of ids) {
    let token: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const value = await boards.api.api<{ comments?: any[]; continuationToken?: string }>(organization, `${segment(repository.project)}/_apis/wit/workItems/${id}/comments?order=asc&$top=200${token ? `&continuationToken=${encodeURIComponent(token)}` : ''}`, 'GET', undefined, { version: COMMENTS_VERSION });
      for (const comment of value?.comments ?? []) {
        // Azure DevOps writes a varying number of fraction digits; AIWS compares ISO times as text.
        const created = Date.parse(String(comment?.createdDate ?? ''));
        if (!Number.isSafeInteger(comment?.id) || comment.isDeleted || !Number.isFinite(created) || created < Date.parse(since)) continue;
        const raw = String(comment.text ?? ''), author = accountOf(comment.createdBy);
        comments.push({ id: comment.id, workItem: id, body: comment.format === 'markdown' ? raw.replace(COMMENT_MARKER, '').trim() : toText(raw), author: author?.login ?? 'unknown', ...(author ? { authorId: author.id } : {}),
          trusted: await boards.trusted(organization, repository.project, connection, author), createdAt: new Date(created).toISOString(), url: workItemUrl(boards, repository, id), own: raw.includes(COMMENT_MARKER) });
      }
      token = typeof value?.continuationToken === 'string' && value.continuationToken ? value.continuationToken : undefined;
      if (!token) break;
    }
  }
  return comments.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id - b.id);
}

/** Posts a Markdown comment on a work item. */
export async function postComment(boards: AzureBoards, project: Project, workItem: number, body: string): Promise<{ id: number; url: string }> {
  const { repository } = boardOf(project);
  if (!Number.isSafeInteger(workItem) || workItem < 1) throw new ControlError('A work item id is a positive integer.');
  const created = await boards.api.api<any>(repository.organization, `${segment(repository.project)}/_apis/wit/workItems/${workItem}/comments?format=markdown`, 'POST', { text: `${body}\n\n${COMMENT_MARKER}` }, { version: COMMENTS_VERSION });
  if (!Number.isSafeInteger(created?.id)) throw new ControlError('Azure DevOps did not return the comment.', 502);
  return { id: created.id, url: workItemUrl(boards, repository, workItem) };
}

/** Marks a comment as picked up (👍, Azure DevOps has no "eyes") or refused (😕). */
export async function reactToComment(boards: AzureBoards, project: Project, commentId: number, reaction: 'seen' | 'failed', workItem: number | undefined): Promise<void> {
  const { repository } = boardOf(project);
  if (!Number.isSafeInteger(workItem) || !Number.isSafeInteger(commentId)) throw new ControlError('Azure DevOps reactions need the comment and its work item.');
  await boards.api.api(repository.organization, `${segment(repository.project)}/_apis/wit/workItems/${workItem}/comments/${commentId}/reactions/${reaction === 'seen' ? 'like' : 'confused'}`, 'PUT', undefined, { version: REACTIONS_VERSION });
}
