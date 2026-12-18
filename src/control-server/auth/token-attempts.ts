import { isIP } from 'node:net';
import type { RequestClient } from '../http/request.js';

/**
 * Wrong tokens per client: the one counter for every token the service checks itself (the control token and API tokens
 * as bearers or `?token=`, the first-run and break-glass tokens on the sign-in page), and the owner of which of them the
 * audit log records. A client is its address, or for IPv6 its /64 network, which one host or home network routinely
 * holds in full. After TOKEN_ATTEMPT_LIMIT wrong tokens within fifteen minutes the client is refused for a minute; every
 * further wrong token after that doubles the refusal, up to fifteen minutes, until the client has been quiet for fifteen
 * minutes. A request straight from this computer (RequestClient.local) is counted but never refused, so the desktop app
 * and the local CLI keep working whatever reaches the service through the network.
 */
export const TOKEN_ATTEMPT_LIMIT = 10;
/** Wrong-token audit records of all clients together per fifteen minutes; one summary record follows, then none until the window ends. */
export const TOKEN_AUDIT_LIMIT = 100;
const WINDOW_MS = 15 * 60_000, FIRST_REFUSAL_MS = 60_000, MAX_REFUSAL_MS = 15 * 60_000, MAX_ADDRESSES = 10_000;

interface Attempts { failures: number[]; strikes: number; refusedUntil: number }
/**
 * A wrong token: how many the client sent within the window (at most one more than the limit), how long it is refused
 * from now on (0: not refused), and what the audit log gets: this failure (`record`), nothing, or one summary that
 * wrong tokens are not recorded until `until` (epoch milliseconds) because too many were recorded already.
 */
export interface TokenFailure { count: number; refusedMs: number; audit: 'record' | 'none' | { until: number } }

export class TokenAttempts {
  private readonly clients = new Map<string, Attempts>();
  private recorded = { since: -Infinity, count: 0 };
  constructor(private readonly now: () => number = Date.now) {}

  /** Milliseconds until the client may present a token again; 0 when it may now. */
  retryAfter(client: RequestClient): number {
    if (client.local) return 0;
    return Math.max(0, (this.clients.get(key(client))?.refusedUntil ?? 0) - this.now());
  }

  fail(client: RequestClient): TokenFailure {
    const at = this.now(), id = key(client);
    let attempts = this.clients.get(id);
    if (attempts && at - Math.max(attempts.failures.at(-1) ?? 0, attempts.refusedUntil) >= WINDOW_MS) attempts = undefined;
    attempts ??= { failures: [], strikes: 0, refusedUntil: 0 };
    attempts.failures = [...attempts.failures.filter((time) => at - time < WINDOW_MS), at].slice(-(TOKEN_ATTEMPT_LIMIT + 1));
    // The most recently failing clients are kept; the oldest goes first when there are too many.
    this.clients.delete(id); this.clients.set(id, attempts);
    if (this.clients.size > MAX_ADDRESSES) this.clients.delete(this.clients.keys().next().value!);
    const count = attempts.failures.length;
    if (client.local || (attempts.strikes === 0 && count < TOKEN_ATTEMPT_LIMIT)) return { count, refusedMs: 0, audit: this.audit(at, count <= TOKEN_ATTEMPT_LIMIT) };
    const refusedMs = Math.min(FIRST_REFUSAL_MS * 2 ** attempts.strikes, MAX_REFUSAL_MS);
    attempts.strikes += 1; attempts.refusedUntil = at + refusedMs;
    return { count, refusedMs, audit: this.audit(at, true) };
  }

  /**
   * Whether a failure the client's own limit lets through is recorded: the first TOKEN_AUDIT_LIMIT of all clients within
   * a window are, the next one becomes the summary, the rest are not. So many clients, each within its own limit,
   * cannot fill the log either.
   */
  private audit(at: number, wanted: boolean): TokenFailure['audit'] {
    if (!wanted) return 'none';
    if (at - this.recorded.since >= WINDOW_MS) this.recorded = { since: at, count: 0 };
    this.recorded.count += 1;
    if (this.recorded.count <= TOKEN_AUDIT_LIMIT) return 'record';
    return this.recorded.count === TOKEN_AUDIT_LIMIT + 1 ? { until: this.recorded.since + WINDOW_MS } : 'none';
  }
}

/** Local requests are counted apart, so a proxy's address that happens to be loopback never shares their counter. */
const key = (client: RequestClient): string => client.local ? `local ${client.address}` : isIP(client.address) === 6 ? ipv6Network(client.address) : client.address;

/** The /64 network of a valid IPv6 address, such as `2001:db8:0:1::/64`. */
function ipv6Network(address: string): string {
  const [head = '', tail] = address.split('%')[0]!.toLowerCase().split('::');
  // An embedded IPv4 address fills the last two groups, so it never reaches the first four.
  const groups = (part: string | undefined): string[] => part ? part.split(':').flatMap((group) => group.includes('.') ? ['0', '0'] : [group]) : [];
  const front = groups(head), back = groups(tail);
  const all = tail === undefined ? front : [...front, ...Array<string>(Math.max(0, 8 - front.length - back.length)).fill('0'), ...back];
  return `${all.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}
