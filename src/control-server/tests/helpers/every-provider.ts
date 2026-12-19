import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { aiProviders } from '../../ai-providers/index.js';

/**
 * A new installation adds only the default provider. Tests that run other providers start from a data folder where every
 * built-in provider is added, as a user would add them in Settings. A settings file the folder already has is kept.
 */
export function everyProvider(dataDir: string): string {
  mkdirSync(dataDir, { recursive: true });
  const file = join(dataDir, 'settings.json');
  if (!existsSync(file)) writeFileSync(file, JSON.stringify({ addedProviders: aiProviders.ids() }));
  return dataDir;
}
