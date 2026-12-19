import { redactSecrets } from '../../shared/core/redact.js';
import { aiProviders } from '../ai-providers/index.js';
import { RUN_TOKEN_PATTERN, RUN_TOKEN_PREFIX } from '../run-tokens.js';
import { API_TOKEN_PATTERN, PERSONAL_TOKEN_PREFIX, SERVICE_TOKEN_PREFIX } from '../auth/api-tokens.js';
import type { ControlStore } from '../store.js';
import type { ControlEvent, Run, TaskMessage } from '../types.js';
import { newId, now } from './common.js';
import { assertFreeForm } from '../db/mapping.js';

const MAX_EVENTS = 20_000, MAX_EVENT_BYTES = 8_000_000, MAX_MESSAGES = 10_000;
/** Tokens recognised by their shape, without knowing their value: run tokens and API tokens. */
const TOKEN_PREFIXES = [RUN_TOKEN_PREFIX, PERSONAL_TOKEN_PREFIX, SERVICE_TOKEN_PREFIX], TOKEN_PATTERNS = [RUN_TOKEN_PATTERN, API_TOKEN_PATTERN];

/**
 * Writes the event journal and task conversations. Every entry is redacted of the
 * control token, run and API tokens and the credentials in the environment, and both logs stay bounded.
 */
export class Journal {
  private source: ControlEvent[] | undefined;
  private bytes = 0;
  /** `credentialEnv` names the environment variables of code host credentials (CodeHosts.credentialEnv); `heldSecrets` are secret values held in memory (CodeHosts.secrets). */
  constructor(private readonly store: ControlStore, private readonly token: () => string | undefined, private readonly credentialEnv: () => string[] = () => [], private readonly heldSecrets: () => string[] = () => []) {}

  /** Secret values that must never reach the journal, a conversation or a code host. */
  private secrets(): string[] {
    return [this.token(), ...this.credentialEnv().map((name) => process.env[name]), ...this.heldSecrets(), ...aiProviders.list().flatMap((provider) => provider.credentialEnv.map((name) => process.env[name]))]
      .filter((secret): secret is string => Boolean(secret && secret.length >= 8));
  }
  redact<T>(value: T): T {
    const secrets = this.secrets();
    // Output lines are journaled often; most contain no secret at all.
    if (typeof value === 'string' && !TOKEN_PREFIXES.some((prefix) => value.includes(prefix)) && !secrets.some((secret) => value.includes(secret))) return value;
    return redactSecrets(value, { secrets, patterns: TOKEN_PATTERNS, replacement: '[redacted]', sensitiveKeyPattern: /$^/ });
  }
  event(runId: string | null, taskId: string | null, type: string, message: string, data?: Record<string, unknown>): ControlEvent {
    // Event data is stored as typed columns and key/value rows (db/codecs/journal.ts): no nested objects.
    if (data !== undefined) assertFreeForm(data, `event ${type} data`);
    const events = this.store.state.events;
    if (this.source !== events) { this.source = events; this.bytes = events.reduce((sum, entry) => sum + entry.message.length, 0); }
    const entry: ControlEvent = { id: newId('event'), runId, taskId, type, message: this.redact(message).slice(0, 16_000), ...(data === undefined ? {} : { data: this.redact(data) }), createdAt: now() };
    events.push(entry); this.bytes += entry.message.length;
    // Keep the event journal bounded by both count and text size, even for noisy tools.
    let remove = 0;
    while (remove < events.length - 1 && (this.bytes > MAX_EVENT_BYTES || events.length - remove > MAX_EVENTS)) this.bytes -= events[remove++]!.message.length;
    if (remove) events.splice(0, remove);
    return entry;
  }
  message(taskId: string, authorType: TaskMessage['authorType'], text: string, run?: Run): TaskMessage {
    const agent = run?.executionSnapshot?.agent;
    const value: TaskMessage = { id: newId('message'), taskId, runId: run?.id ?? null, agentId: agent?.id ?? null, authorType, authorName: authorType === 'user' ? 'You' : authorType === 'system' ? 'System' : agent?.name ?? run?.provider ?? 'Agent', text: this.redact(text).slice(0, 30000), createdAt: now() };
    const messages = this.store.state.messages;
    messages.push(value); if (messages.length > MAX_MESSAGES) messages.splice(0, messages.length - MAX_MESSAGES);
    return value;
  }
}
