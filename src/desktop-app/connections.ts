import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { LOOPBACK_HOSTS } from '../control-server/http/request.js';
import { readJsonFile, writeJsonFileAtomic } from '../shared/core/json.js';
import { defaultControlDataDir } from '../shared/core/paths.js';
import { CONTROL_TOKEN_ENV, CONTROL_URL_ENV } from '../shared/core/control-endpoint.js';

/**
 * The services the desktop app can show (single owner): "This computer" (the app's own local service) and the saved
 * remote connections, of which one is active at a time. AIWS_CONTROL_URL (with AIWS_CONTROL_TOKEN) set before launch
 * overrides them. A token is stored encrypted with the operating system's key store (Electron safeStorage), never
 * returned to a page, and bound to the origin it was saved for.
 */
export const LOCAL_CONNECTION = 'local';

/** Electron's safeStorage, injected so the store can be tested without Electron. */
export interface SecretStorage {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
  /** Linux only: the key store in use; `basic_text` (no keyring) encrypts with a fixed key, which is no protection. */
  getSelectedStorageBackend?(): string;
}

/** Why a connection was refused; the interface translates the code. */
export type ConnectionErrorCode = 'invalid-name' | 'invalid-url' | 'insecure-http' | 'invalid-token' | 'invalid-fingerprint'
  | 'encryption-unavailable' | 'not-found' | 'environment-override';
export class ConnectionError extends Error {
  constructor(readonly code: ConnectionErrorCode, message: string) { super(message); this.name = 'ConnectionError'; }
}

interface StoredConnection { id: string; name: string; url: string; token?: string; allowInsecureHttp?: boolean; certificateFingerprint?: string }
interface StoredFile { version: 1; active: string; connections: StoredConnection[] }

/** What a page may see of a saved connection: never its token. */
export interface ConnectionView { id: string; name: string; url: string; hasToken: boolean; allowInsecureHttp: boolean; certificateFingerprint?: string }
export interface ConnectionsView {
  /** The saved choice: `local` or a connection id. */
  active: string;
  /** Set when AIWS_CONTROL_URL overrides the saved choice. */
  environment?: { url: string; hasToken: boolean };
  /** Whether tokens can be stored (the operating system's key store is available). */
  encryption: boolean;
  connections: ConnectionView[];
}

/** What the windows load: the local service, or a remote one with the bearer the main process adds for its origin only. */
export type ConnectionTarget =
  | { kind: 'local' }
  | { kind: 'remote'; source: 'environment' | 'saved'; id?: string; name: string; url: URL; token?: string; certificateFingerprint?: string };

export interface ConnectionInput { id?: string; name?: unknown; url?: unknown; token?: unknown; clearToken?: unknown; allowInsecureHttp?: unknown; certificateFingerprint?: unknown }
/** A service to test: a new one (URL and token from the form) or a saved one, whose token is used only for its own origin. */
export interface ConnectionProbe { url: URL; token?: string; certificateFingerprint?: string }

const NAME_LIMIT = 80, URL_LIMIT = 2048, TOKEN_LIMIT = 4096;
/** Electron's certificate fingerprint: `sha256/` and the base64 SHA-256 of the certificate. */
const FINGERPRINT = /^sha256\/[A-Za-z0-9+/]{43}=$/;
/** A bearer goes into an HTTP header: printable ASCII without spaces. */
const TOKEN = /^[\x21-\x7e]+$/;

export const isLoopbackHost = (hostname: string): boolean => LOOPBACK_HOSTS.includes(hostname.replace(/^\[|\]$/g, ''));

/**
 * The one URL rule of the desktop app. Only http(s) without credentials, query or fragment. Plain http reaches another
 * computer only when `allowInsecureHttp` is set: the token, the session cookie and the page itself would travel in
 * clear text. A loopback address (a `kubectl port-forward`) is always allowed.
 */
export function connectionUrl(value: unknown, allowInsecureHttp = false): URL {
  if (typeof value !== 'string' || !value.trim() || value.length > URL_LIMIT) throw new ConnectionError('invalid-url', 'The connection URL is missing or too long.');
  let url: URL;
  try { url = new URL(value.trim()); } catch { throw new ConnectionError('invalid-url', 'The connection URL is not a valid URL.'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new ConnectionError('invalid-url', 'The connection URL must be an HTTP(S) URL without embedded credentials, query or fragment.');
  }
  if (url.protocol === 'http:' && !allowInsecureHttp && !isLoopbackHost(url.hostname)) {
    throw new ConnectionError('insecure-http', 'A connection to another computer must use https.');
  }
  return url;
}

/**
 * AIWS_CONTROL_URL keeps its earlier rule: http to another computer is refused only when AIWS_CONTROL_TOKEN would be
 * sent over it.
 */
function environmentTarget(env: NodeJS.ProcessEnv): ConnectionTarget | undefined {
  const value = env[CONTROL_URL_ENV]?.trim();
  if (!value) return undefined;
  const token = env[CONTROL_TOKEN_ENV]?.trim() || undefined;
  let url: URL;
  try { url = connectionUrl(value, !token); } catch (error) {
    if (error instanceof ConnectionError && error.code === 'insecure-http') throw new Error('AIWS_CONTROL_URL must use https to send AIWS_CONTROL_TOKEN to another computer.');
    throw new Error('AIWS_CONTROL_URL must be an HTTP(S) URL without embedded credentials.');
  }
  return { kind: 'remote', source: 'environment', name: CONTROL_URL_ENV, url, ...(token ? { token } : {}) };
}

const text = (value: unknown, limit: number): string | undefined => typeof value === 'string' && value.trim() && value.trim().length <= limit ? value.trim() : undefined;
const display = (url: URL): string => url.pathname === '/' ? url.origin : `${url.origin}${url.pathname}`;

export class DesktopConnections {
  private file: StoredFile = { version: 1, active: LOCAL_CONNECTION, connections: [] };
  private writes: Promise<void> = Promise.resolve();

  constructor(
    private readonly storage: SecretStorage,
    private readonly path = join(defaultControlDataDir(), 'desktop-connections.json'),
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  /** Reads the saved connections; a missing or unreadable file means none (the local service). */
  async load(): Promise<void> {
    const saved = await readJsonFile<Partial<StoredFile>>(this.path).catch(() => null);
    const connections = Array.isArray(saved?.connections) ? saved.connections.filter((item): item is StoredConnection =>
      !!item && typeof item.id === 'string' && typeof item.name === 'string' && typeof item.url === 'string') : [];
    const active = typeof saved?.active === 'string' && connections.some(item => item.id === saved.active) ? saved.active : LOCAL_CONNECTION;
    this.file = { version: 1, active, connections };
  }

  /** The service the windows show now. AIWS_CONTROL_URL wins; a saved connection that is no longer valid falls back to the local service. */
  target(): ConnectionTarget {
    const environment = environmentTarget(this.env);
    if (environment) return environment;
    const saved = this.file.connections.find(item => item.id === this.file.active);
    if (!saved) return { kind: 'local' };
    let url: URL;
    try { url = connectionUrl(saved.url, saved.allowInsecureHttp); } catch { return { kind: 'local' }; }
    const token = this.token(saved, url);
    return { kind: 'remote', source: 'saved', id: saved.id, name: saved.name, url, ...(token ? { token } : {}), ...(saved.certificateFingerprint ? { certificateFingerprint: saved.certificateFingerprint } : {}) };
  }

  /** Whether AIWS_CONTROL_URL overrides the saved connections (the app then runs no local service). */
  overridden(): boolean { return !!this.env[CONTROL_URL_ENV]?.trim(); }

  list(): ConnectionsView {
    const url = this.env[CONTROL_URL_ENV]?.trim();
    return {
      active: this.file.active,
      ...(url ? { environment: { url, hasToken: !!this.env[CONTROL_TOKEN_ENV]?.trim() } } : {}),
      encryption: this.encryptionAvailable(),
      connections: this.file.connections.map(item => ({ id: item.id, name: item.name, url: item.url, hasToken: !!item.token, allowInsecureHttp: !!item.allowInsecureHttp,
        ...(item.certificateFingerprint ? { certificateFingerprint: item.certificateFingerprint } : {}) })),
    };
  }

  /**
   * Validates and saves a new or changed connection. The token is write-only: omitted, it is kept, but only while the
   * origin stays the same, so a changed address never receives the token saved for the old one.
   */
  async save(input: ConnectionInput): Promise<ConnectionView> {
    const record = this.normalize(input), existing = this.file.connections.some(item => item.id === record.id);
    const connections = existing ? this.file.connections.map(item => item.id === record.id ? record : item) : [...this.file.connections, record];
    await this.write({ ...this.file, connections });
    return this.list().connections.find(item => item.id === record.id)!;
  }

  /** Checks a connection as save() would, without saving it: its name and address as they would be stored. */
  validate(input: ConnectionInput): { name: string; url: string } {
    const { name, url } = this.normalize(input);
    return { name, url };
  }

  private normalize(input: ConnectionInput): StoredConnection {
    const name = text(input.name, NAME_LIMIT);
    if (!name) throw new ConnectionError('invalid-name', `The connection name must be 1-${NAME_LIMIT} characters.`);
    const allowInsecureHttp = input.allowInsecureHttp === true;
    const url = connectionUrl(input.url, allowInsecureHttp);
    if (input.certificateFingerprint != null && typeof input.certificateFingerprint !== 'string') throw new ConnectionError('invalid-fingerprint', 'The certificate fingerprint is invalid.');
    const fingerprint = input.certificateFingerprint?.trim() || undefined;
    if (fingerprint && (!FINGERPRINT.test(fingerprint) || url.protocol !== 'https:')) throw new ConnectionError('invalid-fingerprint', 'A trusted certificate needs an https URL and an sha256/ fingerprint.');
    const existing = input.id === undefined ? undefined : this.file.connections.find(item => item.id === input.id);
    if (input.id !== undefined && !existing) throw new ConnectionError('not-found', 'The connection does not exist.');
    let token: string | undefined;
    if (input.token !== undefined && input.token !== null && input.token !== '') {
      if (typeof input.token !== 'string' || input.token.length > TOKEN_LIMIT || !TOKEN.test(input.token.trim())) throw new ConnectionError('invalid-token', 'The token is invalid.');
      if (!this.encryptionAvailable()) throw new ConnectionError('encryption-unavailable', 'This computer has no secure storage for the token.');
      token = this.storage.encryptString(input.token.trim()).toString('base64');
    } else if (existing?.token && input.clearToken !== true && existing.url && sameOrigin(existing.url, url)) token = existing.token;
    return { id: existing?.id ?? randomUUID(), name, url: display(url), ...(token ? { token } : {}), ...(allowInsecureHttp && url.protocol === 'http:' && !isLoopbackHost(url.hostname) ? { allowInsecureHttp: true } : {}), ...(fingerprint ? { certificateFingerprint: fingerprint } : {}) };
  }

  async remove(id: string): Promise<void> {
    if (!this.file.connections.some(item => item.id === id)) throw new ConnectionError('not-found', 'The connection does not exist.');
    await this.write({ ...this.file, active: this.file.active === id ? LOCAL_CONNECTION : this.file.active, connections: this.file.connections.filter(item => item.id !== id) });
  }

  /** Makes `local` or a saved connection the active one. Refused while AIWS_CONTROL_URL overrides the choice. */
  async use(id: string): Promise<void> {
    if (this.overridden()) throw new ConnectionError('environment-override', 'AIWS_CONTROL_URL overrides the saved connections.');
    if (id !== LOCAL_CONNECTION && !this.file.connections.some(item => item.id === id)) throw new ConnectionError('not-found', 'The connection does not exist.');
    await this.write({ ...this.file, active: id });
  }

  /** The service a test reaches. A saved connection's token is sent only to the origin it was saved for. */
  probe(input: ConnectionInput): ConnectionProbe {
    const url = connectionUrl(input.url, input.allowInsecureHttp === true);
    const fingerprint = typeof input.certificateFingerprint === 'string' && FINGERPRINT.test(input.certificateFingerprint) ? input.certificateFingerprint : undefined;
    let token: string | undefined;
    if (typeof input.token === 'string' && input.token.trim()) {
      if (input.token.length > TOKEN_LIMIT || !TOKEN.test(input.token.trim())) throw new ConnectionError('invalid-token', 'The token is invalid.');
      token = input.token.trim();
    } else if (input.id !== undefined && input.clearToken !== true) {
      const saved = this.file.connections.find(item => item.id === input.id);
      if (!saved) throw new ConnectionError('not-found', 'The connection does not exist.');
      if (sameOrigin(saved.url, url)) token = this.token(saved, url);
    }
    return { url, ...(token ? { token } : {}), ...(fingerprint ? { certificateFingerprint: fingerprint } : {}) };
  }

  /**
   * Whether a test may reach this address without asking: the address of a saved connection or of AIWS_CONTROL_URL
   * (the same origin), which the user entered here.
   */
  known(url: URL): boolean {
    return [...this.file.connections.map(item => item.url), ...this.env[CONTROL_URL_ENV]?.trim() ? [this.env[CONTROL_URL_ENV]!.trim()] : []].some(saved => sameOrigin(saved, url));
  }

  /** The name to show for an id in native dialogs and the tray. */
  name(id: string): string | undefined { return id === LOCAL_CONNECTION ? undefined : this.file.connections.find(item => item.id === id)?.name; }

  /**
   * Whether tokens can be stored encrypted. On Linux without a keyring Electron falls back to `basic_text`, whose key is
   * built into Chromium: anyone who can read the file can decrypt it, so that counts as no secure storage.
   */
  private encryptionAvailable(): boolean {
    try { if (!this.storage.isEncryptionAvailable()) return false; } catch { return false; }
    // The backend is reported on Linux only; elsewhere the call is absent or fails, and the platform key store is used.
    try { return this.storage.getSelectedStorageBackend?.() !== 'basic_text'; } catch { return true; }
  }

  /** A stored token, decrypted, for its own origin only; one this computer cannot decrypt (a copied file) is absent. */
  private token(saved: StoredConnection, url: URL): string | undefined {
    if (!saved.token || !sameOrigin(saved.url, url)) return undefined;
    try { return this.storage.decryptString(Buffer.from(saved.token, 'base64')) || undefined; } catch { return undefined; }
  }

  /** Writes run in order; the file is readable by this user only. */
  private write(next: StoredFile): Promise<void> {
    this.file = next;
    const write = this.writes.then(() => writeJsonFileAtomic(this.path, next, { mode: 0o600 }));
    this.writes = write.catch(() => {});
    return write;
  }
}

function sameOrigin(saved: string, url: URL): boolean {
  try { return new URL(saved).origin === url.origin; } catch { return false; }
}
