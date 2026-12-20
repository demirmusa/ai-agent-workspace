import { NATIVE_CONTRACT } from '../shared/contract/native-contract.js';
import { aiProviders } from './ai-providers/index.js';
import type { HistoryPointer } from './history.js';
import { contentText, publicUserText, resumesAgentTurn, stamp, titleText } from './history-records.js';
import { inspectNative } from './native-inspect.js';
import type { AgentExecutionStatus } from './types.js';

export interface HistorySummary { status: AgentExecutionStatus; title: string; timestamp: string }
export const indexedTitles = (pointer: HistoryPointer): boolean => aiProviders.require(pointer.session.provider).historyTitles === 'index';

interface Candidates {
  status: AgentExecutionStatus | null;
  timestamps: string[];
  custom: string[];
  generated: string[];
  users: unknown[];
}

/** The native scan returns newest-first candidates from the same snapshot.
 * Use the common JS date parser and public text filters for untrusted content. */
function summary(value: Candidates): HistorySummary {
  const running = value.users.some((content) => {
    const text = contentText(content);
    return Boolean(publicUserText(text).trim()) || resumesAgentTurn(text);
  });
  let timestamp = '', title = '';
  for (const at of value.timestamps) if ((timestamp = stamp(at, ''))) break;
  for (const names of [value.custom, value.generated]) {
    for (const name of names) if ((title = titleText(name))) break;
    if (title) break;
  }
  return { status: running ? 'running' : value.status ?? 'unknown', title, timestamp };
}

export interface SourceFile { size: number; device: number; inode: number; created: number }
export async function summarizeHistory(files: Array<{ pointer: HistoryPointer; source: SourceFile }>): Promise<HistorySummary[]> {
  const input = files.map(({ pointer, source }) => JSON.stringify({ path: pointer.path, id: pointer.session.sessionId, indexed: indexedTitles(pointer), ...source }) + '\n');
  const result: HistorySummary[] = [];
  await inspectNative(NATIVE_CONTRACT.inspection.historyCommand, input, (value) => {
    if (!value) throw new Error('Session source changed.');
    result.push(summary(value as Candidates));
  });
  if (result.length !== files.length) throw new Error('Incomplete session summary.');
  return result;
}
