import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { defaultControlDataDir } from './paths.js';
import { NATIVE_CONTRACT } from '../contract/native-contract.js';

const endpoint = NATIVE_CONTRACT.controlEndpoint;

/** The port of `aiws control serve`. The desktop app keeps its own (DESKTOP_SERVICE_PORT) and is found through the service lock. */
export const DEFAULT_CONTROL_PORT = endpoint.defaultControlPort;
export const DEFAULT_CONTROL_URL = `http://127.0.0.1:${DEFAULT_CONTROL_PORT}`;
/** The port of `aiws control ui`, next to the control service's 4317. */
export const DEFAULT_UI_PORT = endpoint.defaultUiPort;
/**
 * The address agents (for example Docker workers) use to reach the service, when it differs from the service's own:
 * AIWS_CONTROL_AGENT_URL. The service also accepts its host name in the Host header (http/request.ts).
 */
export const configuredAgentUrl = (): string | undefined => process.env.AIWS_CONTROL_AGENT_URL || undefined;
/** Held by the one service using a data directory; once it listens, the lock also names its address. */
/** The header the app and the CLI name themselves with (`ui`, `cli`) in API requests; the audit log records it as the source. */
export const CLIENT_HEADER = NATIVE_CONTRACT.client.header;
export const SERVICE_LOCK_FILE = endpoint.serviceLockFile;
/** The owner touches its lock regularly; a reused PID never does, so a lock left by a crash goes stale. */
export const SERVICE_LOCK_STALE_MS = endpoint.serviceLockStaleMs;

export function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

/** The data directory of the local service: AIWS_CONTROL_DATA, else the default one. */
export const serviceDataDir = (): string => process.env[endpoint.dataEnv] || defaultControlDataDir();

/** The service holding this data directory's lock: its process ID and, once it listens, its address. Undefined when none runs. */
export function readServiceLock(directory = serviceDataDir()): { pid: number; url?: string } | undefined {
  try {
    const path = join(directory, SERVICE_LOCK_FILE), lock = JSON.parse(readFileSync(path, 'utf8')) as { pid?: unknown; url?: unknown };
    if (typeof lock.pid !== 'number' || !processAlive(lock.pid) || Date.now() - statSync(path).mtimeMs > SERVICE_LOCK_STALE_MS) return undefined;
    return typeof lock.url === 'string' ? { pid: lock.pid, url: lock.url } : { pid: lock.pid };
  } catch { return undefined; }
}

/** The address of the service running on this data directory, if there is one. */
export function localServiceUrl(directory?: string): string | undefined { return readServiceLock(directory)?.url; }

/** Which service `aiws control` talks to: the given URL, AIWS_CONTROL_URL, the running local service, then the default. */
export function resolveControlUrl(explicit?: string): string {
  return explicit || process.env[endpoint.urlEnv] || localServiceUrl() || DEFAULT_CONTROL_URL;
}

/**
 * Names a file holding the control credential, read instead of AIWS_CONTROL_TOKEN: a Kubernetes worker's run token is a
 * mounted Secret that the service replaces in place when it issues a new one (after a restart).
 */
export const CONTROL_TOKEN_FILE_ENV = endpoint.tokenFileEnv;
/** The variables a run's agent gets: where the service is (AIWS_CONTROL_URL), its credential (AIWS_CONTROL_TOKEN) and its run (AIWS_RUN_ID). */
export const CONTROL_URL_ENV = endpoint.urlEnv, CONTROL_TOKEN_ENV = endpoint.tokenEnv, RUN_ID_ENV = NATIVE_CONTRACT.runs.runIdEnv;
/** The service's data directory: AIWS_CONTROL_DATA_DIR (the option default of `aiws control serve`), and AIWS_CONTROL_DATA, which a client also reads to find the local service. */
export const CONTROL_DATA_DIR_ENV = endpoint.dataDirEnv, CONTROL_DATA_ENV = endpoint.dataEnv;

/** The credential `aiws control` sends: AIWS_CONTROL_TOKEN, else the content of the file AIWS_CONTROL_TOKEN_FILE names, read again on every call. */
export function resolveControlToken(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env[endpoint.tokenEnv]) return env[endpoint.tokenEnv];
  const file = env[CONTROL_TOKEN_FILE_ENV];
  if (!file) return undefined;
  try { return readFileSync(file, 'utf8').trim() || undefined; }
  catch (error) { throw new Error(`Cannot read the control token from ${file} (${CONTROL_TOKEN_FILE_ENV}): ${(error as Error).message}`); }
}

/**
 * After a token read from AIWS_CONTROL_TOKEN_FILE was refused: waits up to `waitMs` for the file to hold another token
 * (the service issued a new one after a restart, and the kubelet refreshes a mounted Secret only within about a minute)
 * and returns it, at once when the file already holds another one. Undefined at once when the token does not come from
 * that file (AIWS_CONTROL_TOKEN is set, or no file is named), or when the file did not change in time.
 */
export async function replacedControlToken(previous: string, waitMs: number, env: NodeJS.ProcessEnv = process.env, pollMs = NATIVE_CONTRACT.client.tokenRefreshPollMs): Promise<string | undefined> {
  const read = (): string | undefined => { try { const current = resolveControlToken(env); return current !== previous ? current : undefined; } catch { return undefined; } };
  if (env[endpoint.tokenEnv] || !env[CONTROL_TOKEN_FILE_ENV]) return undefined;
  // The file may already hold the next token: it changed while the refused request was on its way.
  for (const deadline = Date.now() + waitMs; ; await new Promise((resolve) => setTimeout(resolve, pollMs))) {
    const current = read();
    if (current) return current;
    if (Date.now() >= deadline) return undefined;
  }
}
