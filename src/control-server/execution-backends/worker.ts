import { posix } from 'node:path';
import { aiProviders } from '../ai-providers/service.js';
import { ControlError, type ControlSettings, type Project, type ProjectWorkerSettings, type Provider, type WorkerResources } from '../types.js';
import { assertKnown, jsonObject } from '../validation.js';
import type { AgentPaths } from './types.js';

/**
 * What every worker (a Docker container or a Kubernetes pod) gets, whatever runs it: where the agent finds its
 * workspace and the run's files, the user it runs as, its image and how much of the machine it may use. The global
 * settings hold the image and resource defaults (`dockerImage`, `worker`), a project may override each field
 * (`Project.worker`), and `resolveWorker` gives a run the result. CPU and memory are Kubernetes quantities ("500m",
 * "2", "512Mi", "4Gi"); the Docker backend converts them to its own flags.
 */

export const WORKER_PATHS = Object.freeze({ workspace: '/workspace', input: '/run/aiws/input', skills: '/run/aiws/skills' });

/** The run's paths inside a worker container. */
export function workerAgentPaths(): AgentPaths { return { ...WORKER_PATHS, join: posix.join }; }

/** The image and resources one run's worker uses. */
export interface WorkerSpec extends WorkerResources { image: string }

export const DEFAULT_WORKER_IMAGE = 'aiws-control-worker:local';
/** Requests are what Kubernetes reserves for a worker; limits are the most it may use. Docker applies only the limits. */
export const DEFAULT_WORKER_RESOURCES: Readonly<WorkerResources> = Object.freeze({ cpuRequest: '250m', cpuLimit: '2', memoryRequest: '512Mi', memoryLimit: '4Gi', pidsLimit: 512, timeoutMinutes: 24 * 60 });
/** The user every worker runs as, whatever its image says: the base worker image's `node` user. */
export const WORKER_USER = Object.freeze({ uid: 1000, gid: 1000 });

const MiB = 1024 ** 2, GiB = 1024 ** 3, TiB = 1024 ** 4;
/** The smallest and largest value of each worker setting. */
export const WORKER_BOUNDS = Object.freeze({ cpuMillicores: [10, 128_000], memoryBytes: [64 * MiB, TiB], pidsLimit: [64, 65_536], timeoutMinutes: [1, 7 * 24 * 60] } as const);
/** The resource settings, in the order the API, the CLI and the interface list them. */
export const WORKER_RESOURCE_FIELDS = Object.freeze(Object.keys(DEFAULT_WORKER_RESOURCES) as (keyof WorkerResources)[]);
/** An image reference; `//`, `..` and a `.` path segment are refused, so nothing can step out of an allow-listed prefix. */
const IMAGE = /^(?!.*(?:\/\/|\.\.|\/\.(?:\/|$)))[A-Za-z0-9][A-Za-z0-9._/:@-]{0,255}$/;
/** Most entries of the image allow-list. */
const IMAGE_LIST_LIMIT = 100;

/** Millicores of a Kubernetes CPU quantity ("250m", "0.5", "2"); undefined when it is not one. */
export function cpuMillicores(value: string): number | undefined {
  const match = /^(?:(\d{1,9})m|(\d{1,6}(?:\.\d{1,3})?))$/.exec(value);
  if (!match) return undefined;
  return match[1] !== undefined ? Number(match[1]) : Math.round(Number(match[2]) * 1000);
}
const MEMORY_UNITS: Readonly<Record<string, number>> = { '': 1, k: 1e3, M: 1e6, G: 1e9, T: 1e12, Ki: 1024, Mi: MiB, Gi: GiB, Ti: TiB };
/** Bytes of a Kubernetes memory quantity ("512Mi", "4Gi", "1G"), rounded up as Kubernetes does; undefined when it is not one. */
export function memoryBytes(value: string): number | undefined {
  const match = /^(\d{1,15}(?:\.\d{1,6})?)(Ki|Mi|Gi|Ti|k|M|G|T)?$/.exec(value);
  return match ? Math.ceil(Number(match[1]) * MEMORY_UNITS[match[2] ?? '']!) : undefined;
}

const quantity = (parse: (value: string) => number | undefined, [min, max]: readonly [number, number], hint: string) => (value: unknown, field: string): string => {
  const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : undefined, amount = text === undefined ? undefined : parse(text);
  if (amount === undefined || amount < min || amount > max) throw new ControlError(`${field} must be ${hint}.`);
  return text!;
};
const cpu = quantity(cpuMillicores, WORKER_BOUNDS.cpuMillicores, 'a Kubernetes CPU quantity from 10m to 128, such as 500m or 2');
const memory = quantity(memoryBytes, WORKER_BOUNDS.memoryBytes, 'a Kubernetes memory quantity from 64Mi to 1Ti, such as 512Mi or 4Gi');
function whole(value: unknown, field: string, [min, max]: readonly [number, number], unit: string): number {
  if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) throw new ControlError(`${field} must be a whole number of ${unit} from ${min} to ${max}.`);
  return value as number;
}
const RESOURCE_CHECKS: { [K in keyof WorkerResources]: (value: unknown, field: string) => WorkerResources[K] } = {
  cpuRequest: cpu, cpuLimit: cpu, memoryRequest: memory, memoryLimit: memory,
  pidsLimit: (value, field) => whole(value, field, WORKER_BOUNDS.pidsLimit, 'processes'),
  timeoutMinutes: (value, field) => whole(value, field, WORKER_BOUNDS.timeoutMinutes, 'minutes'),
};

/** A worker image reference as `docker run` and a pod spec take it. */
export function validateWorkerImage(value: unknown, field = 'Worker image'): string {
  const image = typeof value === 'string' ? value.trim() : '';
  if (!IMAGE.test(image)) throw new ControlError(`${field} must be an image reference such as ghcr.io/org/worker:1.0.`);
  return image;
}
/** A request above its limit: the request is what the worker is sure to get, so it cannot exceed the most it may use. */
function assertRequests(resources: Partial<WorkerResources>, prefix: string): void {
  if (resources.cpuRequest && resources.cpuLimit && cpuMillicores(resources.cpuRequest)! > cpuMillicores(resources.cpuLimit)!) throw new ControlError(`${prefix}cpuRequest cannot be more than ${prefix}cpuLimit.`);
  if (resources.memoryRequest && resources.memoryLimit && memoryBytes(resources.memoryRequest)! > memoryBytes(resources.memoryLimit)!) throw new ControlError(`${prefix}memoryRequest cannot be more than ${prefix}memoryLimit.`);
}

/** The global worker defaults after a settings change: each given field replaces the current one. */
export function validateWorkerResources(input: unknown, current: WorkerResources = DEFAULT_WORKER_RESOURCES): WorkerResources {
  if (input === undefined) return { ...current };
  const value = jsonObject(input, 'worker'); assertKnown(value, WORKER_RESOURCE_FIELDS, 'worker');
  const result = { ...current } as Record<keyof WorkerResources, unknown>;
  for (const field of WORKER_RESOURCE_FIELDS) if (value[field] !== undefined) result[field] = RESOURCE_CHECKS[field](value[field], `worker.${field}`);
  assertRequests(result as WorkerResources, 'worker.');
  return result as WorkerResources;
}

/**
 * A project's worker overrides after a project change: null clears them all; in an object each given field replaces
 * the project's own, and null or an empty string clears it so the global setting applies. Undefined when nothing is
 * left to override.
 */
export function validateProjectWorker(input: unknown, previous: ProjectWorkerSettings | undefined): ProjectWorkerSettings | undefined {
  if (input === undefined) return previous && { ...previous };
  if (input === null) return undefined;
  const value = jsonObject(input, 'worker'), fields = ['image', ...WORKER_RESOURCE_FIELDS]; assertKnown(value, fields, 'worker');
  const result: Record<string, unknown> = { ...previous };
  for (const field of fields) {
    const given = value[field];
    if (given === undefined) continue;
    if (given === null || given === '') { delete result[field]; continue; }
    result[field] = field === 'image' ? validateWorkerImage(given, 'worker.image') : RESOURCE_CHECKS[field as keyof WorkerResources](given, `worker.${field}`);
  }
  assertRequests(result, 'worker.');
  return Object.keys(result).length ? result as ProjectWorkerSettings : undefined;
}

/**
 * The images team administrators may choose for their projects, set by a system administrator: an exact reference,
 * or a prefix ending in `*` (`registry.example.com/team-a/*`). The global worker image is always allowed.
 */
export function validateWorkerImages(input: unknown): string[] {
  if (!Array.isArray(input) || input.length > IMAGE_LIST_LIMIT) throw new ControlError(`workerImages must be a list of at most ${IMAGE_LIST_LIMIT} image references.`);
  return [...new Set(input.map((item) => {
    const entry = typeof item === 'string' ? item.trim() : '';
    if (!IMAGE.test(entry.endsWith('*') ? entry.slice(0, -1) : entry)) throw new ControlError(`workerImages: ${JSON.stringify(item)} is not an image reference or a prefix ending in *.`);
    return entry;
  }))];
}
/** Whether team administrators may choose `image` for a project without a system administrator. */
export function workerImageAllowed(image: string, settings: Pick<ControlSettings, 'dockerImage' | 'workerImages'>): boolean {
  return image === settings.dockerImage || IMAGE.test(image) && (settings.workerImages ?? []).some((entry) => entry.endsWith('*') ? image.startsWith(entry.slice(0, -1)) : image === entry);
}
/**
 * Whether a project change (the request body's `worker`) needs a system administrator: it picks a new image that is
 * neither the global worker image nor on the allow-list. Clearing the image (back to the global one) and keeping the
 * project's current image need nothing more.
 */
export function workerChangeNeedsSystem(input: unknown, project: Pick<Project, 'worker'> | undefined, settings: Pick<ControlSettings, 'dockerImage' | 'workerImages'>): boolean {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const image = (input as Record<string, unknown>).image;
  if (typeof image !== 'string' || !image.trim()) return false;
  return image.trim() !== project?.worker?.image && !workerImageAllowed(image.trim(), settings);
}

type WorkerSettings = Pick<ControlSettings, 'dockerImage' | 'worker'> & Partial<Pick<ControlSettings, 'executionMode'>>;
type Purpose = 'task' | 'assistant';

/** Operator-selected defaults. Validate with the same rules as project overrides. */
function workerProfile(provider: Provider, purpose: Purpose): ProjectWorkerSettings | undefined {
  const value = process.env.AIWS_CONTROL_WORKER_PROFILES?.trim();
  if (!value || !aiProviders.has(provider)) return;
  const field = 'AIWS_CONTROL_WORKER_PROFILES';
  let input: unknown;
  try { input = JSON.parse(value); } catch { throw new ControlError(`${field} must be valid JSON.`); }
  const profiles = jsonObject(input, field);
  assertKnown(profiles, aiProviders.ids(), field);
  if (!Object.hasOwn(profiles, provider)) return;
  const profile = jsonObject(profiles[provider], field);
  assertKnown(profile, ['task', 'assistant'], field);
  return validateProjectWorker(profile[purpose], undefined);
}

/** An assistant picks its provider after the agent and turn overrides are resolved. */
export function assistantWorker(settings: WorkerSettings, project: Project): (provider: Provider) => WorkerSpec {
  return provider => resolveWorker(settings, project, provider, 'assistant');
}

/** Project overrides win over provider profiles and global defaults. Requests cannot exceed limits. */
export function resolveWorker(settings: WorkerSettings, project?: Pick<Project, 'worker'>, provider?: Provider, purpose: Purpose = 'task'): WorkerSpec {
  const profile = provider && settings.executionMode !== 'native' ? workerProfile(provider, purpose) : undefined;
  const own = profile ? { ...profile, ...project?.worker } : project?.worker ?? {}, base = settings.worker ?? DEFAULT_WORKER_RESOURCES;
  const pick = <K extends keyof WorkerSpec>(field: K, fallback: WorkerSpec[K]): WorkerSpec[K] => (own[field] ?? fallback) as WorkerSpec[K];
  const cpuLimit = pick('cpuLimit', base.cpuLimit), memoryLimit = pick('memoryLimit', base.memoryLimit);
  const cpuRequest = pick('cpuRequest', base.cpuRequest), memoryRequest = pick('memoryRequest', base.memoryRequest);
  return {
    image: pick('image', settings.dockerImage || DEFAULT_WORKER_IMAGE),
    cpuRequest: cpuMillicores(cpuRequest)! > cpuMillicores(cpuLimit)! ? cpuLimit : cpuRequest, cpuLimit,
    memoryRequest: memoryBytes(memoryRequest)! > memoryBytes(memoryLimit)! ? memoryLimit : memoryRequest, memoryLimit,
    pidsLimit: pick('pidsLimit', base.pidsLimit), timeoutMinutes: pick('timeoutMinutes', base.timeoutMinutes),
  };
}
/** The default worker with `image`, for callers without settings. */
export const defaultWorker = (image = DEFAULT_WORKER_IMAGE): WorkerSpec => ({ image, ...DEFAULT_WORKER_RESOURCES });
