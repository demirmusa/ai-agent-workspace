import { parse } from 'yaml';
import { MAX_REPOSITORY_FILE } from './code-hosts.js';
import { workerImageAllowed } from './execution-backends/worker.js';
import { labelKey } from './labels.js';
import { ControlError, type ControlSettings } from './types.js';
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
/** Project fields `.aiws.yml` may set. */
export const AIWS_FILE_FIELDS = ['name', 'description', 'worker', 'maxConcurrent', 'autoStartWorkItems', 'autoStartLabel', 'labels', 'taskMergeMode', 'autoMerge'] as const;
/** Project fields the defaults of a batch may set: every field of the file but the name, which is the repository's own. */
export const ONBOARDING_DEFAULT_FIELDS = AIWS_FILE_FIELDS.filter((field) => field !== 'name');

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
    else warnings.push(`${AIWS_FILE}: ${key.slice(0, 100)} is not a project setting AIWS reads, so it was ignored.`);
  }
  return { fields, warnings };
}

/**
 * The fields a repository's project starts with: the batch's defaults, then what the repository's own file says. Labels
 * of both are kept (the file's version of a label wins); worker fields are merged one by one. A worker image the file
 * names is used only when team administrators could choose it too (settings.workerImages), since whoever can push to the
 * repository wrote it; otherwise the image is left out and a warning says so.
 */
export function onboardingFields(defaults: Record<string, unknown>, file: Record<string, unknown>, settings: Pick<ControlSettings, 'dockerImage' | 'workerImages'>): { fields: Record<string, unknown>; warnings: string[] } {
  const warnings: string[] = [], own = { ...file };
  const worker = own.worker && typeof own.worker === 'object' && !Array.isArray(own.worker) ? { ...own.worker as Record<string, unknown> } : own.worker;
  if (worker && typeof worker === 'object' && typeof (worker as Record<string, unknown>).image === 'string') {
    const image = String((worker as Record<string, unknown>).image).trim();
    if (!workerImageAllowed(image, settings)) {
      delete (worker as Record<string, unknown>).image;
      warnings.push(`${AIWS_FILE} names the worker image ${image.slice(0, 200)}, which is not on the images team administrators may choose (settings workerImages), so the project uses ${typeof (defaults.worker as Record<string, unknown> | undefined)?.image === 'string' ? 'the image of the defaults' : 'the global worker image'}.`);
    }
  }
  if (worker !== undefined) own.worker = worker;
  const fields: Record<string, unknown> = { ...defaults, ...own };
  if (isObject(defaults.worker) && isObject(own.worker)) fields.worker = { ...defaults.worker, ...own.worker };
  if (Array.isArray(defaults.labels) && Array.isArray(own.labels)) {
    const name = (label: unknown) => labelKey(String(isObject(label) ? label.name ?? '' : label));
    const mine = new Set(own.labels.map(name));
    fields.labels = [...own.labels, ...defaults.labels.filter((label) => !mine.has(name(label)))];
  }
  return { fields, warnings };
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
