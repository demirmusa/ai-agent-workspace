import { describe, expect, it } from 'vitest';
import { archivePath, readZipEntries, writeZipArchive } from '../core/zip-archive.js';

const LIMITS = { files: 10, fileBytes: 1024, totalBytes: 2048 };
const fail = (message: string): never => { throw new Error(message); };
const read = (archive: Buffer) => readZipEntries(archive, LIMITS, (name) => archivePath(name) ?? fail(`outside: ${name}`), fail);

describe('ZIP archives', () => {
  it('round-trips files with their execute bit', () => {
    const files = read(writeZipArchive(new Map([['run.sh', { content: Buffer.from('#!/bin/sh\n'), executable: true }], ['a/b.txt', Buffer.from('b')]])));
    expect([...files]).toEqual([['run.sh', { content: Buffer.from('#!/bin/sh\n'), executable: true }], ['a/b.txt', { content: Buffer.from('b') }]]);
  });
  it('keeps paths inside the archive', () => {
    expect(archivePath('./a\\b.txt')).toBe('a/b.txt');
    for (const path of ['', '/etc/passwd', 'C:/x', '../x', 'a/../../x', 'a//b', 'a/./b', 'nul.txt', 'a/con', 'name.', 'a\0b']) expect(archivePath(path), path).toBeUndefined();
  });
  it('refuses oversized, duplicated and linked entries and files that are not ZIP archives', () => {
    expect(() => read(writeZipArchive(new Map([['big', Buffer.alloc(1025)]])))).toThrow('larger than');
    expect(() => read(writeZipArchive(new Map([['a', Buffer.alloc(1000)], ['b', Buffer.alloc(1000)], ['c', Buffer.alloc(100)]])))).toThrow('at most');
    expect(() => read(writeZipArchive(new Map([['a', Buffer.from('1')], ['./a', Buffer.from('2')]])))).toThrow('appears twice');
    const link = writeZipArchive(new Map([['link', Buffer.from('/etc/passwd')]]));
    link.writeUInt32LE((0o120777 << 16) >>> 0, link.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 38);
    expect(() => read(link)).toThrow('symbolic link');
    expect(() => read(Buffer.from('not a zip'))).toThrow('not a ZIP');
  });
});
