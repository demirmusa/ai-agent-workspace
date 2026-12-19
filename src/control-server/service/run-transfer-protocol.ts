import type { ArchiveLimits } from '../../shared/core/zip-archive.js';
import { NATIVE_CONTRACT } from '../../shared/contract/native-contract.js';

/**
 * What the service (run-transfer.ts, http/routes/tasks.ts) and a remote worker (`aiws control transfer`) agree on when
 * a run's workspace moves between them. It imports nothing heavy, so the worker's CLI loads only this. The values live
 * in the shared contract (shared/contract/native-contract.json), which the Rust worker reads too.
 */
const transfer = NATIVE_CONTRACT.transfer;

/** The run input archive: prompt.md, agents.json, images and the run's skills. Workers read it with the same limits. */
export const RUN_INPUT_LIMITS: Readonly<ArchiveLimits> = transfer.runInputLimits;
/** The top folders of the run input archive and the run folders they come from. */
export const RUN_INPUT_FOLDERS: readonly string[] = transfer.runInputFolders;
/** Content types a result bundle may be uploaded as; the first is the bundle's own, which downloads and uploads name. */
export const RESULT_BUNDLE_TYPES: readonly string[] = transfer.resultBundleTypes;
export const BUNDLE_CONTENT_TYPE = RESULT_BUNDLE_TYPES[0]!;
/** Response headers of the source download: the task branch and the commit the bundle holds, which the result must start from. */
export const SOURCE_HEADERS: Readonly<{ branch: string; commit: string }> = transfer.sourceHeaders;
/** How long each download or upload of `aiws control transfer` may take unless --timeout says otherwise. */
export const DEFAULT_TRANSFER_TIMEOUT_SECONDS = transfer.defaultTimeoutSeconds;
/** What applying a result did: the task branch moved from `base` to `head` by `commits` commits (none when the worker changed nothing). */
export interface TransferResult { runId: string; branch: string; base: string; head: string; commits: number }
