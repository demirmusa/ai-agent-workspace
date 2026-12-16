import { parse } from 'yaml';
import { MAX_REPOSITORY_FILE } from './code-hosts.js';
import { DEFAULT_WORKER_RESOURCES, WORKER_RESOURCE_FIELDS, cpuMillicores, memoryBytes, workerImageAllowed } from './execution-backends/worker.js';
import { labelKey } from './labels.js';
import { ControlError, type ControlSettings, type WorkerResources } from './types.js';
import { assertKnown, jsonObject } from './validation.js';

/**
 * What a repository says about the project it becomes when it is onboarded (bulk onboarding and opt-in discovery,
 * service/onboarding.ts): the `.aiws.yml` file at its root, the defaults an administrator gives a whole batch, and the
 * settings of opt-in discovery. The values are project fields; ProjectManager validates them like any project's.
 */

/** The file that opts a repository in to discovery and carries its project defaults. */
export const AIWS_FILE = '.aiws.yml';
/** Larger files are refused; a project's defaults are a few lines. */
export const MAX_AIWS_FILE = MAX_REPOSITORY_FILE;
/**
 * Project fields `.aiws.yml` may set. Merge settings are not among them: merging agent work without review is an
 * administrator's decision, not one for whoever can push to the repository.
 */
export const AIWS_FILE_FIELDS = ['name', 'description', 'worker', 'maxConcurrent', 'autoStartWorkItems', 'autoStartLabel', 'labels'] as const;
/** Project fields the defaults of a batch may set: the file's fields but the name, which is the repository's own, and the merge settings. */
export const ONBOARDING_DEFAULT_FIELDS = [...AIWS_FILE_FIELDS.filter((field) => field !== 'name'), 'taskMergeMode', 'autoMerge'] as const;

/** The defaults of a batch, checked for unknown fields; ProjectManager.checkFields checks the values. */
export function onboardingDefaults(input: unknown): Record<string, unknown> {
  if (input === undefined || input === null) return {};
  const value = jsonObject(input, 'defaults');
  assertKnown(value, ONBOARDING_DEFAULT_FIELDS, 'defaults');
  return structuredClone(value);
}

/** Project fields from a `.aiws.yml`; keys AIWS does not read are reported as warnings, not errors, so newer files still work. */
export function parseAiwsFile(text: string): { fields: Record<string, unknown>; warnings: string[] } {
  if (Buffer.byteLength(text) > MAX_AIWS_FILE) throw new ControlError(`${AIWS_FILE} is larger than ${MAX_AIWS_FILE / 1024} KiB.`);
  let value: unknown;
  // Aliases are limited so a small file cannot expand into a huge value.
  try { value = parse(text, { maxAliasCount: 20, prettyErrors: false }); }
  catch (error) { throw new ControlError(`${AIWS_FILE} is not valid YAML: ${String((error as Error).message).split('\n')[0]}`); }
  if (value === null || value === undefined) return { fields: {}, warnings: [] };
  if (typeof value !== 'object' || Array.isArray(value)) throw new ControlError(`${AIWS_FILE} must be a mapping of project settings, such as "maxConcurrent: 2".`);
  const fields: Record<string, unknown> = {}, warnings: string[] = [];
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if ((AIWS_FILE_FIELDS as readonly string[]).includes(key)) fields[key] = entry;
    else if (key === 'autoMerge' || key === 'taskMergeMode') warnings.push(`${AIWS_FILE}: ${key} was ignored: only an administrator decides how agent work is merged.`);
    else warnings.push(`${AIWS_FILE}: ${key.slice(0, 100)} is not a project setting AIWS reads, so it was ignored.`);
  }
  return { fields, warnings };
}

/**
 * The fields a repository's project starts with: the batch's defaults, then what the repository's own file says. Labels
 * of both are kept (the file's version of a label wins); worker fields are merged one by one.
 *
 * Whoever can push to the repository wrote the file, so it may narrow what an administrator granted but never widen it.
 * This function is the one place that enforces that; every value it drops or lowers gets a warning:
 * - `maxConcurrent` is at most the defaults' value, the global limit and the team's limit (`caps.teamMaxConcurrent`).
 * - Each worker resource is at most the defaults' value, or the global worker setting when the defaults leave it out.
 * - `autoStartWorkItems` from the file may only turn auto-start off; it turns it on only when the defaults already do.
 * - `autoStartLabel` cannot replace or clear a label the defaults set (that would start other work items).
 * - A worker image is used only when team administrators could choose it too (settings.workerImages).
 * - Clearing a value the defaults set (null or an empty value) counts as widening it and is dropped.
 */
export function onboardingFields(defaults: Record<string, unknown>, file: Record<string, unknown>, settings: Pick<ControlSettings, 'dockerImage' | 'workerImages' | 'maxConcurrent' | 'worker'>, caps: { teamMaxConcurrent?: number | undefined } = {}): { fields: Record<string, unknown>; warnings: string[] } {
  const warnings: string[] = [], own = { ...file };
  const drop = (field: string, reason: string) => { delete own[field]; warnings.push(`${AIWS_FILE}: ${field} was ignored because ${reason}.`); };
  const cleared = (value: unknown) => value === null || value === '';

  if ('maxConcurrent' in own) {
    const limits = [[defaults.maxConcurrent, 'the limit of the onboarding defaults'], [settings.maxConcurrent, 'the global agent limit'], [caps.teamMaxConcurrent, 'the team\'s agent limit']]
      .filter((entry): entry is [number, string] => typeof entry[0] === 'number' && entry[0] > 0);
    const ceiling = limits.reduce<[number, string] | undefined>((lowest, entry) => !lowest || entry[0] < lowest[0] ? entry : lowest, undefined);
    if (cleared(own.maxConcurrent) && defaults.maxConcurrent !== undefined) drop('maxConcurrent', 'it would remove the agent limit of the onboarding defaults');
    else if (ceiling && typeof own.maxConcurrent === 'number' && own.maxConcurrent > ceiling[0]) {
      warnings.push(`${AIWS_FILE}: maxConcurrent ${own.maxConcurrent} was lowered to ${ceiling[0]}: the file cannot go above ${ceiling[1]}.`);
      own.maxConcurrent = ceiling[0];
    }
  }

  if ('autoStartWorkItems' in own && own.autoStartWorkItems !== false && !cleared(own.autoStartWorkItems) && defaults.autoStartWorkItems !== true)
    drop('autoStartWorkItems', 'only the onboarding defaults can turn automatic start on');
  if ('autoStartLabel' in own && typeof defaults.autoStartLabel === 'string' && defaults.autoStartLabel && (cleared(own.autoStartLabel) || labelKey(String(own.autoStartLabel)) !== labelKey(defaults.autoStartLabel)))
    drop('autoStartLabel', `the onboarding defaults start only work items labeled ${defaults.autoStartLabel}`);

  if ('worker' in own) {
    if (!isObject(own.worker)) {
      if (isObject(defaults.worker)) drop('worker', 'it would remove the worker settings of the onboarding defaults');
    } else {
      const worker = { ...own.worker }, base = { ...DEFAULT_WORKER_RESOURCES, ...settings.worker } as Record<string, unknown>;
      const given = isObject(defaults.worker) ? defaults.worker : {};
      if (typeof worker.image === 'string' && worker.image.trim() && !workerImageAllowed(worker.image.trim(), settings)) {
        const image = worker.image.trim(); delete worker.image;
        warnings.push(`${AIWS_FILE} names the worker image ${image.slice(0, 200)}, which is not on the images team administrators may choose (settings workerImages), so the project uses ${typeof given.image === 'string' ? 'the image of the defaults' : 'the global worker image'}.`);
      }
      for (const field of WORKER_RESOURCE_FIELDS) {
        if (!(field in worker)) continue;
        const ceiling = given[field] ?? base[field], source = given[field] !== undefined ? 'the value of the onboarding defaults' : 'the global worker setting';
        if (cleared(worker[field])) {
          if (given[field] !== undefined) { delete worker[field]; warnings.push(`${AIWS_FILE}: worker.${field} was ignored because it would remove the value of the onboarding defaults.`); }
          continue;
        }
        const amount = workerAmount(field, worker[field]), most = workerAmount(field, ceiling);
        // A value that is not a quantity stays: ProjectManager rejects it with the validation message.
        if (amount !== undefined && most !== undefined && amount > most) {
          warnings.push(`${AIWS_FILE}: worker.${field} ${String(worker[field]).slice(0, 50)} was lowered to ${String(ceiling)}: the file cannot go above ${source}.`);
          worker[field] = ceiling;
        }
      }
      own.worker = worker;
    }
  }

  const fields: Record<string, unknown> = { ...defaults, ...own };
  if (isObject(defaults.worker) && isObject(own.worker)) fields.worker = { ...defaults.worker, ...own.worker };
  if (Array.isArray(defaults.labels) && Array.isArray(own.labels)) {
    const name = (label: unknown) => labelKey(String(isObject(label) ? label.name ?? '' : label));
    const mine = new Set(own.labels.map(name));
    fields.labels = [...own.labels, ...defaults.labels.filter((label) => !mine.has(name(label)))];
  }
  return { fields, warnings };
}
/** A worker setting as one comparable number: millicores, bytes, processes or minutes; undefined when it is not valid. */
function workerAmount(field: keyof WorkerResources, value: unknown): number | undefined {
  if (field === 'pidsLimit' || field === 'timeoutMinutes') return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : undefined;
  if (text === undefined) return undefined;
  return field === 'cpuRequest' || field === 'cpuLimit' ? cpuMillicores(text) : memoryBytes(text);
}
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** Opt-in discovery: which code host is scanned, how often, and what opts a repository in besides its `.aiws.yml`. */
export interface RepositoryDiscoverySettings {
  host: string;
  /** Minutes between scans. */
  intervalMinutes: number;
  /** Repositories with this topic (tag) on the host are onboarded too, with or without a `.aiws.yml`. */
  topic?: string;
  /** Connect each new project to the host's work tracking (`connections.connect` with no options). */
  connect?: boolean;
}
export const DISCOVERY_INTERVAL = { min: 5, max: 1440, default: 60 } as const;

/** The discovery settings a client sent; null or absent turns discovery off. */
export function validateRepositoryDiscovery(input: unknown): RepositoryDiscoverySettings | undefined {
  if (input === undefined || input === null) return undefined;
  const value = jsonObject(input, 'repositoryDiscovery');
  assertKnown(value, ['host', 'intervalMinutes', 'topic', 'connect'], 'repositoryDiscovery');
  if (typeof value.host !== 'string' || !/^[a-z][a-z0-9-]{1,40}$/.test(value.host)) throw new ControlError('repositoryDiscovery.host must be the id of a code host, such as github.');
  const interval = value.intervalMinutes ?? DISCOVERY_INTERVAL.default;
  if (!Number.isInteger(interval) || (interval as number) < DISCOVERY_INTERVAL.min || (interval as number) > DISCOVERY_INTERVAL.max) throw new ControlError(`repositoryDiscovery.intervalMinutes must be a whole number from ${DISCOVERY_INTERVAL.min} to ${DISCOVERY_INTERVAL.max}.`);
  const topic = value.topic === undefined || value.topic === null || value.topic === '' ? undefined : value.topic;
  if (topic !== undefined && (typeof topic !== 'string' || !/^[a-z0-9][a-z0-9-]{0,49}$/.test(topic))) throw new ControlError('repositoryDiscovery.topic must be 1 to 50 lowercase letters, digits or dashes.');
  if (value.connect !== undefined && typeof value.connect !== 'boolean') throw new ControlError('repositoryDiscovery.connect must be a boolean.');
  return { host: value.host, intervalMinutes: interval as number, ...(topic ? { topic } : {}), ...(value.connect ? { connect: true } : {}) };
}
