import type { ArchiveLimits } from '../../shared/core/zip-archive.js';
import { NATIVE_CONTRACT } from '../../shared/contract/native-contract.js';

/**
 * What the service (run-transfer.ts, http/routes/tasks.ts) and a remote worker (`aiws control transfer` of the native
 * binary, rust/crates/aiws-worker/src/transfer.rs) agree on when a run's workspace moves between them. The values live
 * in the shared contract (shared/contract/native-contract.json), which the binary reads too; the run input archive's
 * format is kept equal by the shared vectors (shared/contract/vectors/zip-archives.json).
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
/** What applying a result did: the task branch moved from `base` to `head` by `commits` commits (none when the worker changed nothing). */
export interface TransferResult { runId: string; branch: string; base: string; head: string; commits: number }
