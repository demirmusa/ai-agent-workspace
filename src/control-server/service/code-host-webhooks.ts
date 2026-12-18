import type { CodeHostProvider, CodeHostChange, CodeHostWebhookRequest, CodeHosts } from '../code-hosts.js';
import { ControlError } from '../types.js';
import { publicOrigin } from '../auth/authentication.js';
import { receivesWebhooks, type CodeHostChangeFeed } from './code-host-changes.js';
import type { ControlContext } from './context.js';

/** The largest webhook body read; a larger one is refused (413) before it is verified. GitHub's issue, comment, pull request and board events stay far below it. */
export const WEBHOOK_BODY_BYTES = 1024 * 1024;
/** Delivery ids remembered per service to drop repeated deliveries; the oldest are forgotten first. */
export const MAX_REMEMBERED_DELIVERIES = 10_000;
/** Every refused delivery gets this answer, whatever the reason: a missing, malformed or wrong signature, or a host that cannot verify. */
const UNAUTHORIZED = 'Unauthorized.';
/** Hosts that do not take deliveries answer like a route that does not exist. */
const NOT_FOUND = 'API endpoint not found.';
const ID = /^[\w.:-]{1,200}$/;

/** One host's webhook endpoint as settings and `GET /api/code-hosts/polling` show it. */
export interface CodeHostWebhookStatus {
  host: string;
  /** The path the host sends deliveries to; `url` adds AIWS_CONTROL_PUBLIC_URL when it is set. */
  path: string; url?: string;
  /** Whether deliveries are taken now (automatic sync on, change detection `webhook` or `both`, no configuration problem). */
  active: boolean; error?: string;
  accepted: number; duplicates: number; refused: number; lastDeliveryAt?: string; lastRefusedAt?: string;
}
interface Counters { accepted: number; duplicates: number; refused: number; lastDeliveryAt?: number; lastRefusedAt?: number }
export interface WebhookReceipt { duplicate: boolean; projects: number }

/** The public address people and code hosts reach the service at (AIWS_CONTROL_PUBLIC_URL), when a valid one is configured. */
function configuredOrigin(): string | undefined {
  try { return publicOrigin(process.env.AIWS_CONTROL_PUBLIC_URL?.trim() ?? '').origin; } catch { return undefined; }
}

/**
 * Webhook deliveries from code hosts (`POST /api/code-hosts/:host/webhook`). The route is public: a delivery carries no
 * session or token, so nothing in it is trusted until the host verified its signature over the raw body. Verified
 * deliveries are deduplicated by their id (a replayed or redelivered request changes nothing) and their changes go to
 * the one change feed (CodeHostChangeFeed.received), the same entry polling uses. A delivery only makes projects
 * synchronize sooner: the sync reads the host itself, so the content of a delivery never becomes a task, and the
 * trust rules of the sync (who may open work for an agent) apply unchanged. Polling stays the fallback for deliveries
 * that never arrive.
 */
export class CodeHostWebhookIntake {
  /** Delivery ids already taken, per host, in arrival order (`<host>\n<id>`). */
  private readonly seen = new Set<string>();
  private readonly counters = new Map<string, Counters>();
  constructor(private readonly ctx: ControlContext, private readonly hosts: CodeHosts, private readonly feed: CodeHostChangeFeed) {}

  /** The host that takes deliveries at this id now; else 404, as if the endpoint did not exist. Checked before the body is read. */
  host(hostId: string): CodeHostProvider {
    const host = this.hosts.get(hostId);
    if (!host?.webhooks || !this.hosts.enabled(host) || !receivesWebhooks(this.ctx.state.settings, host)) throw new ControlError(NOT_FOUND, 404);
    return host;
  }

  /** Verifies, deduplicates and applies one delivery. A refused one throws 401 without saying why. */
  async receive(host: CodeHostProvider, request: CodeHostWebhookRequest): Promise<WebhookReceipt> {
    const counters = this.of(host);
    let verified = false;
    try { verified = host.webhooks?.verify(request) === true; } catch { verified = false; }
    if (!verified) { counters.refused++; counters.lastRefusedAt = Date.now(); throw new ControlError(UNAUTHORIZED, 401); }
    const projects = this.ctx.state.projects.filter((project) => this.hosts.ofProject(project) === host).map((project) => structuredClone(project));
    let delivery;
    try { delivery = await host.webhooks!.parse(request, projects); } catch { throw new ControlError('Invalid delivery.', 400); }
    if (typeof delivery?.id !== 'string' || !ID.test(delivery.id)) throw new ControlError('Invalid delivery.', 400);
    const key = `${host.id}\n${delivery.id}`;
    if (this.seen.has(key)) { counters.duplicates++; return { duplicate: true, projects: 0 }; }
    this.remember(key);
    counters.accepted++; counters.lastDeliveryAt = Date.now();
    const changes = (Array.isArray(delivery.changes) ? delivery.changes : []).filter((change): change is CodeHostChange => typeof change?.repository === 'string');
    // The host may have been turned off while it read the delivery.
    if (this.ctx.closing || !this.hosts.enabled(host)) return { duplicate: false, projects: 0 };
    return { duplicate: false, projects: this.feed.received(host, changes).length };
  }

  /** Every host that can take deliveries, with what arrived since the service started. */
  status(): CodeHostWebhookStatus[] {
    const origin = configuredOrigin();
    return this.hosts.list().filter((host) => host.webhooks && this.hosts.enabled(host)).map((host) => {
      const counters = this.of(host), path = `/api/code-hosts/${host.id}/webhook`;
      return { host: host.id, path, ...(origin ? { url: `${origin}${path}` } : {}), active: receivesWebhooks(this.ctx.state.settings, host), ...(host.webhooks!.error ? { error: host.webhooks!.error } : {}),
        accepted: counters.accepted, duplicates: counters.duplicates, refused: counters.refused,
        ...(counters.lastDeliveryAt ? { lastDeliveryAt: new Date(counters.lastDeliveryAt).toISOString() } : {}), ...(counters.lastRefusedAt ? { lastRefusedAt: new Date(counters.lastRefusedAt).toISOString() } : {}) };
    });
  }

  private of(host: CodeHostProvider): Counters {
    let counters = this.counters.get(host.id);
    if (!counters) this.counters.set(host.id, counters = { accepted: 0, duplicates: 0, refused: 0 });
    return counters;
  }
  private remember(key: string): void {
    this.seen.add(key);
    // A Set iterates in insertion order: the first entry is the oldest.
    if (this.seen.size > MAX_REMEMBERED_DELIVERIES) this.seen.delete(this.seen.values().next().value!);
  }
}
