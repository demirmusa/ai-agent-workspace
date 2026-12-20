import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { archivePath, readZipEntries, type ArchiveFile, type ArchiveLimits } from '../core/zip-archive.js';

import { hasNativeBinary } from './helpers/native.js';
import { zipFixture } from './helpers/zip.js';

const LIMITS = { files: 10, fileBytes: 1024, totalBytes: 2048 };
const fail = (message: string): never => { throw new Error(message); };
const read = (archive: Buffer) => readZipEntries(archive, LIMITS, (name) => archivePath(name) ?? fail(`outside: ${name}`), fail);

describe('ZIP archives', () => {
  it.skipIf(!hasNativeBinary)('round-trips files with their execute bit', async () => {
    const files = await read(zipFixture(new Map([['run.sh', { content: Buffer.from('#!/bin/sh\n'), executable: true }], ['a/b.txt', Buffer.from('b')]])));
    expect([...files]).toEqual([['run.sh', { content: Buffer.from('#!/bin/sh\n'), executable: true }], ['a/b.txt', { content: Buffer.from('b') }]]);
  });
  it('keeps paths inside the archive', () => {
    expect(archivePath('./a\\b.txt')).toBe('a/b.txt');
    for (const path of ['', '/etc/passwd', 'C:/x', '../x', 'a/../../x', 'a//b', 'a/./b', 'nul.txt', 'a/con', 'name.', 'a\0b']) expect(archivePath(path), path).toBeUndefined();
  });
  it.skipIf(!hasNativeBinary)('streams binary entries across pipe boundaries and preserves empty files', async () => {
    const content = Buffer.alloc(196_609, 0xff);
    const archive = zipFixture(new Map([['d/ü.bin', content], ['empty', Buffer.alloc(0)]]));
    const files = await readZipEntries(archive, { files: 2, fileBytes: content.length, totalBytes: content.length }, (name) => name, fail);
    expect(files.get('d/ü.bin')?.content.equals(content)).toBe(true);
    expect(files.get('empty')?.content.length).toBe(0);
  });
  it.skipIf(!hasNativeBinary)('refuses oversized, duplicated and linked entries and files that are not ZIP archives', async () => {
    await expect(read(zipFixture(new Map([['big', Buffer.alloc(1025)]])))).rejects.toThrow('larger than');
    await expect(read(zipFixture(new Map([['a', Buffer.alloc(1000)], ['b', Buffer.alloc(1000)], ['c', Buffer.alloc(100)]])))).rejects.toThrow('at most');
    await expect(read(zipFixture(new Map([['a', Buffer.from('1')], ['./a', Buffer.from('2')]])))).rejects.toThrow('appears twice');
    const badCrc = zipFixture(new Map([['bad', Buffer.from('unchanged')]]));
    badCrc.writeUInt32LE(0, badCrc.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 16);
    await expect(read(badCrc)).rejects.toThrow('is damaged');
    const link = zipFixture(new Map([['link', Buffer.from('/etc/passwd')]]));
    link.writeUInt32LE((0o120777 << 16) >>> 0, link.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 38);
    await expect(read(link)).rejects.toThrow('symbolic link');
    await expect(read(Buffer.from('not a zip'))).rejects.toThrow('not a ZIP');
  });

});

/** The cases the native binary's run input reader runs too (rust/crates/aiws-worker/src/archive.rs). */
describe('ZIP archives as the shared vectors say', () => {
  const vectors = <T>(name: string): T => JSON.parse(readFileSync(new URL(`../contract/vectors/${name}`, import.meta.url), 'utf8')) as T;
  it('turns entry names into paths inside the archive', () => {
    for (const { value, path } of vectors<{ cases: Array<{ value: string; path: string | null }> }>('archive-paths.json').cases) expect(archivePath(value) ?? null, JSON.stringify(value)).toBe(path);
  });
  it.skipIf(!hasNativeBinary)('reads or refuses each archive', async () => {
    type Case = { name: string; limits: ArchiveLimits; archive: string; files?: Record<string, { content: string; executable: boolean }>; error?: string };
    const rule = (name: string) => archivePath(name) ?? fail(`ZIP entry ${name} must stay inside the archive.`);
    for (const entry of vectors<{ cases: Case[] }>('zip-archives.json').cases) {
      const archive = Buffer.from(entry.archive, 'base64');
      if (entry.error !== undefined) { await expect(readZipEntries(archive, entry.limits, rule, fail), entry.name).rejects.toThrow(new Error(entry.error)); continue; }
      const files = await readZipEntries(archive, entry.limits, rule, fail);
      const expected = Object.entries(entry.files!).map(([path, file]): [string, ArchiveFile] => [path, { content: Buffer.from(file.content, 'base64'), ...(file.executable ? { executable: true } : {}) }]);
      expect([...files], entry.name).toEqual(expected);
      // What the writer makes of these files reads back the same.
      expect([...await readZipEntries(zipFixture(new Map(expected)), entry.limits, rule, fail)], entry.name).toEqual(expected);
    }
  });
});
