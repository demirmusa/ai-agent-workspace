import { createHmac } from 'node:crypto';
import { randomSecret } from '../../shared/core/hash.js';
import { ControlError } from '../types.js';
import { tokenMatches } from './request.js';

/**
 * Signed addresses of a project's videos and sounds. A <video> or <audio> element sends no Authorization header, and the
 * control token never goes into a URL, so the address itself carries the permission: whoever may read a file gets one that
 * opens that file only, until it expires or the service restarts.
 */
const LINK_LIFETIME_MS = 12 * 60 * 60_000;
const key = randomSecret();
interface MediaFile { project: string; task: string; path: string }
const sign = (file: MediaFile, expires: number): string => createHmac('sha256', key).update(JSON.stringify([file.project, file.task, file.path, expires])).digest('base64url');

export function mediaLink(file: MediaFile): string {
  // Whole hours, so reading the file again gives the same address for a while and a player is not reloaded.
  const expires = Math.ceil((Date.now() + LINK_LIFETIME_MS) / 3_600_000) * 3_600_000;
  const query = new URLSearchParams({ path: file.path, ...(file.task ? { task: file.task } : {}), expires: String(expires), token: sign(file, expires) });
  return `/api/projects/${encodeURIComponent(file.project)}/files/media?${query}`;
}

/** Refuses an address that was not signed for this file or has expired. */
export function verifyMediaLink(project: string, query: URLSearchParams): void {
  const expires = Number(query.get('expires')), file = { project, task: query.get('task') ?? '', path: query.get('path') ?? '' };
  if (!tokenMatches(query.get('token') ?? undefined, sign(file, expires)) || Date.now() > expires) throw new ControlError('This media address is not valid or has expired. Open the file again.', 403);
}
