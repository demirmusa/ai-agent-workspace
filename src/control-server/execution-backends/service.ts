import { ControlError, type ExecutionMode, type Run } from '../types.js';
import { DockerBackend } from './docker.js';
import { KubernetesBackend } from './kubernetes.js';
import { NativeBackend } from './native.js';
import { MACHINE_MAX_CONCURRENT, type ExecutionBackend, type ExecutionBackendInfo, type ExecutionCapabilities } from './types.js';

/** What an execution mode no backend registers can do: nothing that needs a backend. */
const NO_CAPABILITIES: ExecutionCapabilities = Object.freeze({ host: false, pause: false, pty: false });

/**
 * The single list of execution backends and so of the valid execution modes. Settings validation, the interface, the
 * CLI, launching and every capability check read from here; adding a backend means implementing ExecutionBackend
 * and registering it.
 */
export class ExecutionBackendsService {
  private readonly backends = new Map<ExecutionMode, ExecutionBackend>();

  /** Adds a backend; registering the same ID again replaces it in place. */
  register(backend: ExecutionBackend | (new () => ExecutionBackend)): this {
    const instance = typeof backend === 'function' ? new backend() : backend;
    this.backends.set(instance.id, instance);
    return this;
  }
  unregister(id: ExecutionMode): void { this.backends.delete(id); }
  /** Backends in registration order. */
  list(): ExecutionBackend[] { return [...this.backends.values()]; }
  ids(): ExecutionMode[] { return [...this.backends.keys()]; }
  has(id: unknown): id is ExecutionMode { return typeof id === 'string' && this.backends.has(id); }
  get(id: string): ExecutionBackend | undefined { return this.backends.get(id); }
  require(id: string): ExecutionBackend {
    const backend = this.get(id);
    if (!backend) throw new ControlError(`Unknown execution mode: ${id}. Choose ${this.names()}.`, 409);
    return backend;
  }
  /** The backend that runs `run`. */
  forRun(run: Pick<Run, 'executionMode'>): ExecutionBackend { return this.require(run.executionMode); }
  /** What the backend of `mode` can do; a mode no backend registers (a run from a removed backend) can do nothing. */
  capabilities(mode: ExecutionMode): ExecutionCapabilities { return this.get(mode)?.capabilities ?? NO_CAPABILITIES; }
  /** The highest limit on concurrent runs (global, team or project) the backend of `mode` accepts. */
  maxConcurrent(mode: ExecutionMode): number { return this.capabilities(mode).maxConcurrent ?? MACHINE_MAX_CONCURRENT; }
  /** Checks a limit on concurrent runs against the bound of `mode`; `subject` names it in the error, such as "Project maxConcurrent". */
  concurrencyLimit(value: unknown, mode: ExecutionMode, subject: string): number {
    const bound = this.maxConcurrent(mode);
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > bound) throw new ControlError(`${subject} must be between 1 and ${bound} in ${mode} execution mode.`);
    return value;
  }
  /** IDs joined for messages: "native or docker". */
  names(conjunction = 'or'): string {
    const ids = this.ids();
    return ids.length > 1 ? `${ids.slice(0, -1).join(', ')} ${conjunction} ${ids.at(-1)}` : ids.join('');
  }
  info(): ExecutionBackendInfo[] { return this.list().map(({ id, name, label, capabilities }) => ({ id, name, label, capabilities: { ...capabilities, maxConcurrent: this.maxConcurrent(id) } })); }
}

export const executionBackends = new ExecutionBackendsService()
  .register(NativeBackend)
  .register(DockerBackend)
  .register(KubernetesBackend);
