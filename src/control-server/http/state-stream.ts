import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ControlService } from '../service.js';
import type { ServiceMetrics } from '../metrics.js';
import type { ControlState } from '../types.js';
import type { RecordViews } from '../service/state-view.js';
import { formatJournalCursor, JOURNAL_DELTA, parseJournalCursor, type JournalCursor, type JournalEntries } from '../store-journal.js';
import type { BroadcastChanges } from '../db/change-capture.js';
import type { Authentication, Principal } from '../auth/authentication.js';
import type { Permissions, VisibleScope } from '../auth/permissions.js';
import { EventStreams } from './event-stream.js';
import { StatePatches } from './state-patches.js';

interface Listener { principal: Principal; key: string }
interface Audience { scope: VisibleScope; streams: Set<ServerResponse> }
export interface StateStreamDependencies { service: ControlService; permissions: Permissions; auth: Authentication; metrics?: ServiceMetrics | undefined }

/**
 * The `/api/events` feed. Each listener receives only what its access lets it see (auth/permissions.ts). Listeners with
 * the same access form one audience, which shares one patch per broadcast (state-patches.ts). At every state broadcast each listener's
 * access is computed again: a listener whose session ended is disconnected, and so is one whose access changed (a new
 * role, a project moved to another team); its EventSource reconnects and receives a full state of what it now sees.
 */
export class StateStream {
  private readonly streams = new EventStreams<Listener>((stream, { key }) => {
    const audience = this.audiences.get(key);
    if (audience?.streams.delete(stream) && !audience.streams.size) {
      this.audiences.delete(key);
      this.baselines.delete(key);
    }
  });
  private readonly baselines = new Map<string, StatePatches>();
  /** The listeners by access key, as of the latest broadcast or connection. */
  private audiences = new Map<string, Audience>();
  constructor(private readonly deps: StateStreamDependencies) {}

  get size(): number { return this.streams.size; }

  /**
   * A new listener receives the full state. One that reconnects with the journal cursor of the last message it received
   * (`Last-Event-ID`) receives, instead of the newest page of the journal, exactly the entries it missed as the state's
   * `delta`; when they are too many, or the cursor is not one this journal gave, the newest page as for a new listener.
   */
  open(request: IncomingMessage, response: ServerResponse, principal: Principal): void {
    const { service, permissions } = this.deps, access = permissions.access(principal), scope = permissions.scope(access);
    const journal = service.store.journal, resume = parseJournalCursor(request.headers['last-event-id']);
    const missed = resume && journal.since(resume, JOURNAL_DELTA.entries);
    const initial = missed ? { type: 'state', state: scope.state(service.publicState(false)), revision: service.stateRevision(), delta: scope.journal(missed.entries) }
      : { type: 'state', state: scope.state(service.publicState()), revision: service.stateRevision() };
    this.streams.open(request, response, initial, { principal, key: access.key }, formatJournalCursor(missed ? missed.cursor : journal.cursor()));
    const audience = this.audiences.get(access.key);
    if (audience) audience.streams.add(response); else this.audiences.set(access.key, { scope, streams: new Set([response]) });
  }

  /**
   * A state broadcast: each audience gets a patch against its previous broadcast, and the journal entries it may see.
   * `changes` (the records changed since the previous broadcast) serves every audience: each gets the ones it may see,
   * and the others as removed. `records` are changed tasks, runs and questions outside the live state the view holds:
   * they go in the patch too, so a client that loaded them keeps them current.
   */
  change(state: ControlState, delta: JournalEntries | undefined, changes: BroadcastChanges, cursor?: JournalCursor, records: RecordViews = {}): void {
    this.regroup();
    for (const [key, { scope, streams }] of this.audiences) {
      let baseline = this.baselines.get(key);
      if (!baseline) this.baselines.set(key, baseline = new StatePatches(this.deps.metrics));
      this.streams.send('state', { ...baseline.next(scope.state(state) as unknown as Record<string, unknown>, changes, scope.state(records as ControlState) as unknown as Record<string, unknown>, scope), revision: this.deps.service.stateRevision(), ...(delta ? { delta: scope.journal(delta) } : {}) }, streams, cursor && formatJournalCursor(cursor));
    }
  }

  /**
   * Any other event (terminal output, terminals, files, planning, plugins, run output with journal entries): each
   * audience gets what it may see of it. `cursor` is the journal cursor a message with journal entries reaches.
   */
  send(type: string, value: object, cursor?: JournalCursor): void {
    if (!this.streams.size) return;
    for (const { scope, streams } of this.audiences.values()) {
      const visible = scope.message(type, value);
      if (visible) this.streams.send(type, visible, streams, cursor && formatJournalCursor(cursor));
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
      if (!audience) audiences.set(access.key, audience = { scope: this.deps.permissions.scope(access), streams: new Set() });
      audience.streams.add(stream);
    }
    this.audiences = audiences;
  }
}
