import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APP_USER_MODEL_ID, icoFromPng, installShortcuts, removeStaleElectronShortcut, writeIcon } from '../shortcuts.js';

describe('desktop shortcuts', () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'aiws-shortcuts-')); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('wraps the PNG in a single-entry ICO that Windows can read', () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]), ico = icoFromPng(png, 256);
    expect([ico.readUInt16LE(0), ico.readUInt16LE(2), ico.readUInt16LE(4)]).toEqual([0, 1, 1]);
    expect(ico[6]).toBe(0); expect(ico.readUInt32LE(14)).toBe(png.length); expect(ico.readUInt32LE(18)).toBe(22);
    expect(ico.subarray(22)).toEqual(png);
    expect(readFileSync(writeIcon(join(root, 'data'), png))).toEqual(ico);
  });

  it('writes one shortcut per folder carrying the app identity the running window uses', () => {
    const calls: Array<[string, any]> = [];
    const target = { executable: 'C:/electron.exe', mainScript: 'C:/repo/dist/desktop-app/main.js', workingDirectory: 'C:/repo', iconPath: 'C:/data/aiws.ico' };
    const written = installShortcuts(target, [join(root, 'start'), join(root, 'desktop')], (path, options) => { calls.push([path, options]); return true; });
    expect(written).toEqual([join(root, 'start', 'AI Agent Workspace.lnk'), join(root, 'desktop', 'AI Agent Workspace.lnk')]);
    expect(existsSync(join(root, 'start'))).toBe(true);
    expect(calls[0]![1]).toMatchObject({ target: 'C:/electron.exe', args: '"C:/repo/dist/desktop-app/main.js"', cwd: 'C:/repo', icon: 'C:/data/aiws.ico', appUserModelId: APP_USER_MODEL_ID });
    expect(() => installShortcuts(target, [join(root, 'x')], () => false)).toThrow(/could not write/);
  });

  it('removes the bare Electron shortcut only when it carries this app identity', () => {
    const path = join(root, 'Electron.lnk'); writeFileSync(path, 'lnk');
    expect(removeStaleElectronShortcut(root, () => 'com.other.app')).toBeNull(); expect(existsSync(path)).toBe(true);
    expect(removeStaleElectronShortcut(root, () => APP_USER_MODEL_ID)).toBe(path); expect(existsSync(path)).toBe(false);
    expect(removeStaleElectronShortcut(root, () => APP_USER_MODEL_ID)).toBeNull();
  });
});
