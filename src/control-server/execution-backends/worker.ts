import { posix } from 'node:path';
import type { AgentPaths } from './types.js';

/**
 * What every worker container gets, whatever runs it (Docker, Kubernetes): where the agent finds its workspace and
 * the run's files, and how much of the machine it may use.
 */
export const WORKER_PATHS = Object.freeze({ workspace: '/workspace', input: '/run/aiws/input', skills: '/run/aiws/skills' });

/** The run's paths inside a worker container. */
export function workerAgentPaths(): AgentPaths { return { ...WORKER_PATHS, join: posix.join }; }

/** Resource limits of one worker container: CPUs, memory in GiB and processes. */
export const WORKER_LIMITS = Object.freeze({ cpus: 2, memoryGiB: 4, pids: 512 });
