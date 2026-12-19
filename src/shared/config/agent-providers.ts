/**
 * Agents the Docker runtime installs; every CLI choice and check reads this list. It lives apart from the zod schema
 * (schema.ts builds AgentProviderSchema from it) so the CLI can show these choices without loading zod.
 */
export const AGENT_PROVIDERS = ['claude', 'codex', 'opencode'] as const;
