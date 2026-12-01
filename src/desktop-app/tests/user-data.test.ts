import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CACHE_DIRECTORIES, markCleanExit, prepareProfile, recoverUncleanExit } from '../user-data.js';

describe('desktop browser profile', () => {
  let root: string, profile: string, legacy: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'aiws-profile-')); profile = join(root, 'desktop'); legacy = join(root, 'Electron'); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('copies only the interface storage from the shared profile, once, and leaves the shared profile intact', () => {
    for (const name of ['Local Storage', 'IndexedDB', 'Cache']) { mkdirSync(join(legacy, name), { recursive: true }); writeFileSync(join(legacy, name, 'data'), name); }
    prepareProfile(profile, legacy);
    expect(readFileSync(join(profile, 'Local Storage', 'data'), 'utf8')).toBe('Local Storage');
    expect(readFileSync(join(profile, 'IndexedDB', 'data'), 'utf8')).toBe('IndexedDB');
    expect(existsSync(join(profile, 'Cache'))).toBe(false);
    expect(existsSync(join(legacy, 'Local Storage', 'data'))).toBe(true);
    writeFileSync(join(profile, 'Local Storage', 'data'), 'newer');
    prepareProfile(profile, legacy);
    expect(readFileSync(join(profile, 'Local Storage', 'data'), 'utf8')).toBe('newer');
  });

  it('starts an empty profile when there is no shared profile', () => {
    prepareProfile(profile, join(root, 'missing'));
    expect(existsSync(profile)).toBe(true);
  });

  it('clears only the caches after a run that did not exit cleanly', () => {
    prepareProfile(profile, undefined);
    for (const name of [...CACHE_DIRECTORIES, 'Local Storage']) { mkdirSync(join(profile, name)); writeFileSync(join(profile, name, 'data'), 'x'); }
    expect(recoverUncleanExit(profile)).toBe(false);
    expect(existsSync(join(profile, 'Cache', 'data'))).toBe(true);
    // Killed: the marker stays behind.
    expect(recoverUncleanExit(profile)).toBe(true);
    for (const name of CACHE_DIRECTORIES) expect(existsSync(join(profile, name))).toBe(false);
    expect(readFileSync(join(profile, 'Local Storage', 'data'), 'utf8')).toBe('x');
    markCleanExit(profile); markCleanExit(profile);
    mkdirSync(join(profile, 'Cache'));
    expect(recoverUncleanExit(profile)).toBe(false);
    expect(existsSync(join(profile, 'Cache'))).toBe(true);
  });
});
