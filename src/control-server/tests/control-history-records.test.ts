import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HISTORY_LIMITS, publicUserText, resumesAgentTurn } from '../history-records.js';
import { readTranscriptPage } from '../history-transcript.js';

const NOTIFICATION = '<task-notification>\n<task-id>bty7p4r0u</task-id>\n<status>completed</status>\n<summary>Background command completed</summary>\n</task-notification>';
const HANDBACK = '<agent-message from="a4b6b5e7">\n[Subagent hand-back] The text below is the final report of a subagent this session delegated to.\nTests added.\n</agent-message>';
const REMINDER = '<system-reminder>\nProject instructions\n</system-reminder>';
const SUMMARY = 'This session is being continued from a previous conversation that ran out of context.';
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe('public user text of provider transcripts', () => {
  it('reads PTY pages from the end across UTF-8 block boundaries and filters non-public rows', async () => {
    const root = mkdtempSync(join(tmpdir(), 'aiws-records-')); roots.push(root); const path = join(root, 'session.jsonl');
    const pointer = { path, managed: true, session: { id: 'history_1', sessionId: 's1', cwd: root, provider: 'claude', createdAt: '2026-11-02T10:00:00Z' } } as any;
    const record = (content: string, sessionId = 's1') => JSON.stringify({ type: 'user', sessionId, message: { role: 'user', content } });
    const source = [record('First'), record('İkinci'), record('Başlangıç' + 'ü'.repeat(70000)), record('Hidden', 'another'), record(NOTIFICATION), record('Last')].join('\n');
    for (const ending of ['', '\n']) {
      writeFileSync(path, source + ending);
      const tail = await readTranscriptPage(pointer, { tail: '1', limit: 2 });
      expect(tail.messages.map(item => item.text.slice(0, 9))).toEqual(['Başlangıç', 'Last']);
      const first = await readTranscriptPage(pointer, { tail: '1', limit: 2, cursor: tail.nextCursor });
      expect(first.messages.map(item => item.text)).toEqual(['First', 'İkinci']);
      expect(first.nextCursor).toBeNull();
      expect([...first.messages, ...tail.messages]).toEqual((await readTranscriptPage(pointer)).messages);
      await expect(readTranscriptPage(pointer, { tail: '1', cursor: '3' })).rejects.toThrow(/boundary/);
      const oversized = 'x'.repeat(HISTORY_LIMITS.pageBytes + 150000);
      for (const reverse of [true, false]) {
        const rows = [record('Survived'), oversized];
        writeFileSync(path, (reverse ? rows : rows.reverse()).join('\n') + ending);
        const query = reverse ? { tail: '1' } : {};
        const omitted = await readTranscriptPage(pointer, query);
        expect(omitted.messages).toEqual([]);
        expect(omitted.warnings).toHaveLength(1);
        expect(omitted.nextCursor).toBeTruthy();
        const next = await readTranscriptPage(pointer, { ...query, cursor: omitted.nextCursor });
        expect(next.messages.map(item => item.text)).toEqual(['Survived']);
        expect(next.nextCursor).toBeNull();
      }
    }
  });

  it('hides records the provider wrote and keeps what the human typed around injected blocks', () => {
    expect(publicUserText(NOTIFICATION)).toBe('');
    expect(publicUserText(`${NOTIFICATION}\n${NOTIFICATION}`)).toBe('');
    expect(publicUserText(SUMMARY)).toBe('');
    expect(publicUserText(HANDBACK)).toBe('');
    expect(publicUserText(`${REMINDER}\n\nFix the checkout`)).toBe('Fix the checkout');
    expect(publicUserText(`Fix the checkout\n${REMINDER}`)).toBe('Fix the checkout');
    expect(publicUserText(`Keep ${REMINDER} this mention`)).toBe(`Keep ${REMINDER} this mention`);
    expect(publicUserText(`a ${REMINDER} b ${REMINDER}`)).toBe(`a ${REMINDER} b`);
  });
  it('still treats a notification or a compaction summary as the start of agent work', () => {
    expect(resumesAgentTurn(NOTIFICATION)).toBe(true); expect(resumesAgentTurn(SUMMARY)).toBe(true); expect(resumesAgentTurn(HANDBACK)).toBe(true);
    expect(resumesAgentTurn('Fix the checkout')).toBe(false);
  });
  it('does not show background task notifications or subagent hand-backs as user messages in a Claude transcript', async () => {
    const root = mkdtempSync(join(tmpdir(), 'aiws-records-')); roots.push(root); const path = join(root, 'session.jsonl');
    const row = (content: unknown) => ({ type: 'user', sessionId: 's1', timestamp: '2026-11-02T10:00:00Z', message: { role: 'user', content } });
    writeFileSync(path, [row([{ type: 'text', text: REMINDER }, { type: 'text', text: 'Run the tests' }]), row(NOTIFICATION), row(HANDBACK), row(SUMMARY), row('Thanks')].map((entry) => JSON.stringify(entry)).join('\n') + '\n');
    const pointer = { path, managed: true, session: { id: 'history_1', sessionId: 's1', cwd: root, provider: 'claude', createdAt: '2026-11-02T10:00:00Z' } } as any;
    const page = await readTranscriptPage(pointer);
    expect(page.messages.map((message) => message.text)).toEqual(['Run the tests', 'Thanks']);
  });
});
