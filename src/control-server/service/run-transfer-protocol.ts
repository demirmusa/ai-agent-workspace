import type { ArchiveLimits } from '../../shared/core/zip-archive.js';

/**
 * What the service (run-transfer.ts, http/routes/tasks.ts) and a remote worker (`aiws control transfer`) agree on when
 * a run's workspace moves between them. It imports nothing heavy, so the worker's CLI loads only this.
 */

/** The run input archive: prompt.md, agents.json, images and the run's skills. Workers read it with the same limits. */
export const RUN_INPUT_LIMITS: Readonly<ArchiveLimits> = { files: 5_000, fileBytes: 32 * 1024 ** 2, totalBytes: 128 * 1024 ** 2 };
/** The top folders of the run input archive and the run folders they come from. */
export const RUN_INPUT_FOLDERS = ['input', 'skills'] as const;
/** Content types a result bundle may be uploaded as. */
export const RESULT_BUNDLE_TYPES: readonly string[] = ['application/x-git-bundle', 'application/octet-stream'];
/** Response headers of the source download: the task branch and the commit the bundle holds, which the result must start from. */
export const SOURCE_HEADERS = { branch: 'X-AIWS-Branch', commit: 'X-AIWS-Commit' } as const;
/** What applying a result did: the task branch moved from `base` to `head` by `commits` commits (none when the worker changed nothing). */
export interface TransferResult { runId: string; branch: string; base: string; head: string; commits: number }
