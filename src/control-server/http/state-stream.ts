import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ControlService } from '../service.js';
import type { ServiceMetrics } from '../metrics.js';
import type { ControlEvent, ControlState, TaskMessage } from '../types.js';
import type { DirtyRecords } from '../state-changes.js';
import type { Authentication, Principal } from '../auth/authentication.js';
import type { Permissions, VisibleScope } from '../auth/permissions.js';
import { EventStreams } from './event-stream.js';
import { StatePatches } from './state-patches.js';

interface Listener { principal: Principal; key: string }
interface Audience { scope: VisibleScope; streams: ServerResponse[] }
export interface StateStreamDependencies { service: ControlService; permissions: Permissions; auth: Authentication; metrics?: ServiceMetrics | undefined }

/**
 * The `/api/events` feed. Each listener receives only what its access lets it see (auth/permissions.ts). Listeners with
 * the same access form one audience with one patch baseline (state-patches.ts), so a single-user service, or any number
 * of listeners who may see everything, cost what one baseline did before. At every state broadcast each listener's
 * access is computed again: a listener whose session ended is disconnected, and so is one whose access changed (a new
 * role, a project moved to another team); its EventSource reconnects and receives a full state of what it now sees.
 */
export class StateStream {
  private readonly streams = new EventStreams<Listener>();
  private readonly baselines = new Map<string, StatePatches>();
  /** The listeners by access key, as of the latest broadcast or connection. */
  private audiences = new Map<string, Audience>();
  constructor(private readonly deps: StateStreamDependencies) {}

  get size(): number { return this.streams.size; }

  open(request: IncomingMessage, response: ServerResponse, principal: Principal): void {
    const { service, permissions } = this.deps, access = permissions.access(principal), scope = permissions.scope(access);
    // The new listener's full state may be newer than its audience's baseline: the next broadcast to that audience goes out in full.
    this.baselines.get(access.key)?.reset();
    this.streams.open(request, response, { type: 'state', state: scope.state(service.publicState()), revision: service.stateRevision() }, { principal, key: access.key });
    const audience = this.audiences.get(access.key);
    if (audience) audience.streams.push(response); else this.audiences.set(access.key, { scope, streams: [response] });
  }

  /**
   * A state broadcast: each audience gets a patch against its previous broadcast, and the journal entries it may see.
   * `dirty` (the records marked since the previous broadcast) serves every audience: a filtered state holds the same
   * record objects, and a record that becomes visible is new to the audience's baseline, so it is sent in full.
   */
  change(state: ControlState, delta?: { events: ControlEvent[]; messages: TaskMessage[] }, dirty?: DirtyRecords): void {
    this.regroup();
    for (const key of [...this.baselines.keys()]) if (!this.audiences.has(key)) this.baselines.delete(key);
    for (const [key, { scope, streams }] of this.audiences) {
      let baseline = this.baselines.get(key);
      if (!baseline) this.baselines.set(key, baseline = new StatePatches(this.deps.metrics));
      this.streams.send('state', { ...baseline.next(scope.state(state) as unknown as Record<string, unknown>, dirty), revision: this.deps.service.stateRevision(), ...(delta ? { delta: scope.journal(delta) } : {}) }, streams);
    }
  }

  /** Any other event (terminal output, terminals, files, planning, plugins): each audience gets what it may see of it. */
  send(type: string, value: object): void {
    if (!this.streams.size) return;
    for (const { scope, streams } of this.audiences.values()) {
      const visible = scope.message(type, value);
      if (visible) this.streams.send(type, visible, streams);
    }
  }

  close(): void { this.streams.close(); this.audiences.clear(); this.baselines.clear(); }

  /** Groups the listeners by their current access; ends the streams of listeners whose session ended or whose access changed. */
  private regroup(): void {
    const audiences = new Map<string, Audience>();
    for (const [stream, listener] of this.streams.entries()) {
      const principal = this.deps.auth.current(listener.principal), access = principal && this.deps.permissions.access(principal);
      if (!access || access.key !== listener.key) { this.streams.end(stream); continue; }
      let audience = audiences.get(access.key);
      if (!audience) audiences.set(access.key, audience = { scope: this.deps.permissions.scope(access), streams: [] });
      audience.streams.push(stream);
    }
    this.audiences = audiences;
  }
}
