import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ControlError, type Run, type Task } from './types.js';
import type { CodeHostProvider } from './code-hosts.js';
import { PLUGIN_API_VERSION, PLUGIN_LIMITS, fail, type PluginManifest } from './plugin-manifest.js';
import { matchPath, patternParts } from './http/route-pattern.js';
import { runEnded } from './service/common.js';
import type { BroadcastChanges } from './db/change-capture.js';
import type { Page, RunPageQuery, TaskPageQuery } from './db/record-pages.js';

// Task readers decode fresh database objects, but taskViews attaches the store's shared journal summaries.
// Detach those alone, so a legacy full-history reader never needs a second copy of all tasks.
function detachTaskJournals(tasks: Task[]): Task[] {
  for (const task of tasks) if ('journal' in task) task.journal = structuredClone(task.journal);
  return tasks;
}

/**
 * Server code of enabled plugins: activation with its context API, plugin routes, task/run events, prompt contributions,
 * code hosts (context.codeHosts) and per-plugin logs. Server code runs inside the control server with its rights. Docs: src/assets/agent-skills/aiws-plugin-development.
 */
export interface PluginLogEntry { at: string; level: 'info' | 'warn' | 'error'; message: string }
export interface PluginServerStatus { declared: boolean; status: 'inactive' | 'active' | 'error'; error?: string; routes: string[] }
/** What server plugins may call; the server wires it to ControlService. */
export interface PluginServerHost {
  /** The live state (service/state-view.ts liveRecords). */
  state(): unknown;
  /** Every task and every run, read from the database on each call. */
  tasks(): Task[];
  runs(): Run[];
  /** A page of tasks or runs read from the database (db/record-pages.ts). */
  taskPage(query: TaskPageQuery): Page<Task>;
  runPage(query: RunPageQuery): Page<Run>;
  task(taskId: string): Task;
  /** The task or run with this id, or undefined. */
  findTask(taskId: string): Task | undefined;
  findRun(runId: string): Run | undefined;
  saveTask(input: unknown, taskId?: string): Promise<Task>;
  sendTaskMessage(taskId: string, input: unknown): Promise<unknown>;
  /** Calls `listener` after each state broadcast with the records it changed (db/change-capture.ts). */
  onChange(listener: (changes: BroadcastChanges) => void): () => void;
  /** Adds a plugin's code host (control-server/code-hosts.ts); returns the function that removes it. */
  registerCodeHost(pluginId: string, provider: CodeHostProvider): () => void;
}
/** The saved plugin data the context API reads and writes; PluginManager provides it. */
export interface PluginDataStore {
  settings(id: string, manifest: PluginManifest): Record<string, unknown>;
  storage(id: string, key?: string): Promise<unknown>;
  setStorage(id: string, key: string, value: unknown): Promise<void>;
}
export type PluginRouteHandler = (request: PluginRouteRequest) => unknown;
export interface PluginRouteRequest { method: string; path: string; params: Record<string, string>; query: Record<string, string>; body: unknown; headers: Record<string, string | string[] | undefined> }
/** A route result with its own status, body and headers; any other value is sent as 200 JSON. */
export class PluginResponse { constructor(readonly status: number, readonly body: unknown, readonly headers: Record<string, string> = {}) {} }
type PromptContributor = (task: Task, run: Run) => string | undefined | null;
interface ServerRuntime { routes: { method: string; pattern: string; parts: string[]; handler: PluginRouteHandler }[]; listeners: Map<string, Set<(payload: unknown) => void>>; disposers: (() => unknown)[]; prompts: PromptContributor[]; settingsListeners: Set<(settings: Record<string, unknown>) => void> }

function routeParts(pattern: string): string[] {
  if (typeof pattern !== 'string' || !/^\/[A-Za-z0-9/_:.*-]*$/.test(pattern) || pattern.length > 200) fail(`Plugin route ${String(pattern)} must start with / and use letters, digits, :params and *.`);
  return patternParts(pattern);
}
const logText = (part: unknown): string => { try { return typeof part === 'string' ? part : part instanceof Error ? part.stack ?? part.message : JSON.stringify(part) ?? String(part); } catch { return String(part); } };

export class PluginServerRuntimes {
  private readonly runtimes = new Map<string, ServerRuntime>();
  private readonly errors = new Map<string, string>();
  private readonly logs = new Map<string, PluginLogEntry[]>();
  private stopWatching: (() => void) | undefined;

  constructor(private readonly host: PluginServerHost | undefined, private readonly data: PluginDataStore) {}

  /** Starts the task/run event feed. */
  watch(): void { if (this.host && !this.stopWatching) this.stopWatching = this.host.onChange((changes) => this.emitStateEvents(changes)); }
  async close(): Promise<void> { this.stopWatching?.(); this.stopWatching = undefined; for (const id of [...this.runtimes.keys()]) await this.deactivate(id); }
  active(id: string): boolean { return this.runtimes.has(id); }
  status(id: string, declared: boolean): PluginServerStatus {
    const runtime = this.runtimes.get(id), error = this.errors.get(id);
    return { declared, status: runtime ? 'active' : error ? 'error' : 'inactive', ...(error ? { error } : {}), routes: runtime?.routes.map((route) => `${route.method} ${route.pattern}`) ?? [] };
  }
  logsOf(id: string): PluginLogEntry[] { return [...(this.logs.get(id) ?? [])]; }
  /** Drops what is kept for an uninstalled plugin. */
  forget(id: string): void { this.logs.delete(id); this.errors.delete(id); }
  settingsChanged(id: string, settings: Record<string, unknown>): void {
    for (const listener of this.runtimes.get(id)?.settingsListeners ?? []) this.guard(id, 'settings listener', () => listener(settings));
  }

  private log(id: string, level: PluginLogEntry['level'], parts: unknown[]): void {
    const entries = this.logs.get(id) ?? []; entries.push({ at: new Date().toISOString(), level, message: parts.map(logText).join(' ').slice(0, 4_000) });
    if (entries.length > PLUGIN_LIMITS.logs) entries.splice(0, entries.length - PLUGIN_LIMITS.logs);
    this.logs.set(id, entries);
  }
  private guard<T>(id: string, where: string, action: () => T): T | undefined {
    try { const result = action(); if (result instanceof Promise) result.catch((error: unknown) => this.log(id, 'error', [`${where}:`, error])); return result; }
    catch (error) { this.log(id, 'error', [`${where}:`, error]); return undefined; }
  }

  /** Imports the plugin's server module and calls its activate(context); a failure is kept as the plugin's server error. */
  async activate(id: string, directory: string, manifest: PluginManifest): Promise<void> {
    if (!manifest.server || !this.host || this.runtimes.has(id)) return;
    const runtime: ServerRuntime = { routes: [], listeners: new Map(), disposers: [], prompts: [], settingsListeners: new Set() };
    const host = this.host, data = this.data, log = (level: PluginLogEntry['level']) => (...parts: unknown[]) => this.log(id, level, parts);
    // Reading every record grows with the history; the plugin log says so once per activation.
    const warned = new Set<string>(), deprecated = (name: string): void => { if (!warned.has(name)) { warned.add(name); this.log(id, 'warn', [`${name} reads every record and will be removed; use ${name.replace('()', '.query()')} for a page.`]); } };
    const route = (method: string) => (pattern: string, handler: PluginRouteHandler) => {
      if (typeof handler !== 'function') fail('A route handler must be a function.');
      runtime.routes.push({ method, pattern, parts: routeParts(pattern), handler });
    };
    const context = {
      apiVersion: PLUGIN_API_VERSION, plugin: { id, version: manifest.version, directory, manifest: structuredClone(manifest) },
      log: { info: log('info'), warn: log('warn'), error: log('error') },
      settings: { get: (key?: string) => { const values = data.settings(id, manifest); return key === undefined ? values : values[key]; }, onChange: (listener: (settings: Record<string, unknown>) => void) => { runtime.settingsListeners.add(listener); return () => runtime.settingsListeners.delete(listener); } },
      storage: { get: async (key?: string) => data.storage(id, key), set: (key: string, value: unknown) => data.setStorage(id, key, value), delete: (key: string) => data.setStorage(id, key, null) },
      routes: { get: route('GET'), post: route('POST'), put: route('PUT'), patch: route('PATCH'), delete: route('DELETE') },
      events: { on: (event: string, listener: (payload: unknown) => void) => { const set = runtime.listeners.get(event) ?? new Set(); set.add(listener); runtime.listeners.set(event, set); return () => set.delete(listener); } },
      prompt: { contribute: (contributor: PromptContributor) => { runtime.prompts.push(contributor); return () => { runtime.prompts = runtime.prompts.filter((item) => item !== contributor); }; } },
      // The provider is removed again when the plugin is turned off or its server code stops.
      codeHosts: { register: (provider: CodeHostProvider) => { const remove = host.registerCodeHost(id, provider); runtime.disposers.push(remove); return remove; } },
      aiws: {
        // tasks() and runs() read every record; tasks.query() and runs.query() read a page.
        state: () => structuredClone(host.state()),
        tasks: Object.assign(() => { deprecated('aiws.tasks()'); return detachTaskJournals(host.tasks()); }, {
          query: (filter?: unknown) => {
            const page = host.taskPage(pluginTaskQuery(filter));
            detachTaskJournals(page.items);
            return page;
          },
        }),
        runs: Object.assign(() => { deprecated('aiws.runs()'); return host.runs(); }, { query: (filter?: unknown) => host.runPage(pluginRunQuery(filter)) }),
        task: (taskId: string) => structuredClone(host.task(taskId)),
        createTask: (input: unknown) => host.saveTask(input), updateTask: (taskId: string, input: unknown) => host.saveTask(input, taskId),
        setTaskData: (taskId: string, value: Record<string, unknown> | null) => host.saveTask({ pluginData: { [id]: value } }, taskId),
        sendMessage: (taskId: string, text: string) => host.sendTaskMessage(taskId, { text }),
      },
      response: (status: number, body: unknown, headers?: Record<string, string>) => new PluginResponse(status, body, headers),
      onDispose: (dispose: () => unknown) => { runtime.disposers.push(dispose); },
    };
    try {
      // A fresh URL per activation reloads edited server code after the plugin is turned off and on.
      const module = await import(`${pathToFileURL(join(directory, manifest.server)).href}?v=${Date.now()}`) as { activate?: (value: typeof context) => unknown; deactivate?: () => unknown; default?: { activate?: (value: typeof context) => unknown; deactivate?: () => unknown } };
      const entry = module.activate ? module : module.default ?? {};
      if (typeof entry.activate !== 'function') fail(`${manifest.server} must export an activate(context) function.`);
      this.runtimes.set(id, runtime);
      const result = await entry.activate!(context);
      if (typeof result === 'function') runtime.disposers.push(result as () => unknown);
      if (typeof entry.deactivate === 'function') runtime.disposers.push(entry.deactivate);
      this.errors.delete(id); this.log(id, 'info', ['Server code activated.']);
    } catch (error) {
      this.runtimes.delete(id); for (const dispose of runtime.disposers.reverse()) this.guard(id, 'dispose', dispose);
      this.errors.set(id, (error as Error).message); this.log(id, 'error', ['Activation failed:', error]);
    }
  }
  async deactivate(id: string): Promise<void> {
    const runtime = this.runtimes.get(id); if (!runtime) return;
    this.runtimes.delete(id);
    for (const dispose of runtime.disposers.reverse()) { try { await dispose(); } catch (error) { this.log(id, 'error', ['Dispose failed:', error]); } }
    this.log(id, 'info', ['Server code stopped.']);
  }
  /** Runs a plugin's own API route: /api/plugins/:id/routes/... */
  async route(id: string, method: string, path: string, request: Omit<PluginRouteRequest, 'method' | 'path' | 'params'>): Promise<PluginResponse> {
    const runtime = this.runtimes.get(id) ?? fail('This plugin has no running server code. Enable it or check its logs.', 404);
    const segments = patternParts(path);
    for (const route of runtime.routes) {
      if (route.method !== method) continue;
      const params = matchPath(route.parts, segments); if (!params) continue;
      try {
        const result = await route.handler({ ...request, method, path: `/${segments.join('/')}`, params });
        return result instanceof PluginResponse ? result : new PluginResponse(result === undefined ? 204 : 200, result ?? null);
      } catch (error) {
        if (error instanceof ControlError) throw error;
        this.log(id, 'error', [`${method} ${path}:`, error]); return fail(`Plugin route failed: ${(error as Error).message}`, 500);
      }
    }
    return fail(`Plugin route ${method} /${segments.join('/')} not found.`, 404);
  }
  /** Text server plugins add to an agent's task prompt. */
  promptContributions(task: Task, run: Run): string {
    const parts: string[] = [];
    for (const [id, runtime] of this.runtimes) for (const contributor of runtime.prompts) {
      const text = this.guard(id, 'prompt contributor', () => contributor(structuredClone(task), structuredClone(run)));
      if (typeof text === 'string' && text.trim()) parts.push(`[${id}] ${text.trim().slice(0, 20_000)}`);
    }
    return parts.join('\n\n');
  }
  /**
   * Task and run events from the records a broadcast changed: a captured record knows whether it is new, deleted, or
   * what its status and update time were before (db/change-capture.ts), so nothing is kept to compare with.
   */
  private emitStateEvents(changes: BroadcastChanges): void {
    if (!this.host || ![...this.runtimes.values()].some((runtime) => runtime.listeners.size)) return;
    const host = this.host;
    const emit = (event: string, payload: unknown): void => { for (const [id, runtime] of this.runtimes) for (const listener of runtime.listeners.get(event) ?? []) this.guard(id, `${event} listener`, () => listener(structuredClone(payload))); };
    for (const [id, change] of changes.captured.of('tasks')) {
      const task = change.op === 'delete' ? undefined : host.findTask(id);
      if (!task) { if (!change.created) emit('task.deleted', { taskId: id }); continue; }
      if (change.op === 'insert') { emit('task.created', { task }); continue; }
      if (change.oldUpdatedAt === undefined || change.oldUpdatedAt === task.updatedAt) continue;
      emit('task.updated', { task });
      if (change.oldStatus !== undefined && change.oldStatus !== task.status) emit('task.statusChanged', { task, from: change.oldStatus, to: task.status });
    }
    for (const [id, change] of changes.captured.of('runs')) {
      const run = change.op === 'delete' ? undefined : host.findRun(id);
      if (!run) continue;
      if (change.op === 'insert') emit('run.started', { run });
      // A short run may have finished before its first broadcast.
      if (runEnded(run) && (change.op === 'insert' || (change.oldStatus !== undefined && change.oldStatus !== run.status))) emit('run.finished', { run });
    }
    emit('state', {});
  }
}

/** A plugin's `aiws.tasks.query()` filter as a page query; a list may be one value or an array. */
function pluginTaskQuery(filter: unknown): TaskPageQuery {
  const value = pluginFilter(filter), archived = value.archived;
  return {
    projectIds: strings(value.projectId), ids: strings(value.id), statuses: strings(value.status),
    archived: archived === 'all' ? 'all' : archived === true, q: optionalString(value.q), milestoneId: optionalString(value.milestoneId),
    sessionContinuation: typeof value.sessionContinuation === 'boolean' ? value.sessionContinuation : undefined, updatedSince: optionalString(value.updatedSince), order: optionalString(value.order) as TaskPageQuery['order'],
    cursor: optionalString(value.cursor), limit: typeof value.limit === 'number' ? value.limit : undefined,
  };
}
/** A plugin's `aiws.runs.query()` filter as a page query. */
function pluginRunQuery(filter: unknown): RunPageQuery {
  const value = pluginFilter(filter);
  return { projectIds: strings(value.projectId), ids: strings(value.id), taskIds: strings(value.taskId), statuses: strings(value.status), finishedSince: optionalString(value.finishedSince), startedSince: optionalString(value.startedSince), cursor: optionalString(value.cursor), limit: typeof value.limit === 'number' ? value.limit : undefined };
}
function pluginFilter(filter: unknown): Record<string, unknown> {
  if (filter === undefined || filter === null) return {};
  if (typeof filter !== 'object' || Array.isArray(filter)) throw new ControlError('A query filter must be an object.');
  return filter as Record<string, unknown>;
}
const strings = (value: unknown): string[] | undefined => value === undefined ? undefined : (Array.isArray(value) ? value : [value]).map(String);
const optionalString = (value: unknown): string | undefined => typeof value === 'string' && value ? value : undefined;
