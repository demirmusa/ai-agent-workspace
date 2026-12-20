import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { NATIVE_CONTRACT } from '../../shared/contract/native-contract.js';
import { stageUi, vendorPackages, vendorPaths } from '../stage-ui.mjs';

const folders: string[] = [];
const temp = () => { const folder = mkdtempSync(join(tmpdir(), 'aiws-stage-ui-')); folders.push(folder); return folder; };
const put = (file: string, text = 'x') => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };
afterEach(() => { for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true }); });

describe('stage-ui', () => {
  it('stages the control UI without its tests, the bundle and every vendor file the contract names', () => {
    const { vendor, monaco } = NATIVE_CONTRACT.staticAssets;
    expect(vendorPaths()).toEqual([...Object.values(vendor), monaco.root]);
    const source = temp(), target = join(temp(), 'ui');
    put(join(source, 'control-ui/index.html'), '<html>');
    put(join(source, 'control-ui/tests/ui.test.ts'));
    put(join(source, 'dist/ui-bundle/manifest.json'), '{}');
    put(join(source, 'dist/cli/index.js'));
    for (const relative of vendorPaths()) put(join(source, 'node_modules', relative, relative === monaco.root ? 'loader.js' : ''));
    put(join(source, 'node_modules/other/index.js'));
    stageUi(target, source);
    expect(readFileSync(join(target, 'control-ui/index.html'), 'utf8')).toBe('<html>');
    expect(existsSync(join(target, 'control-ui/tests'))).toBe(false);
    expect(existsSync(join(target, 'dist/ui-bundle/manifest.json'))).toBe(true);
    expect(existsSync(join(target, 'dist/cli'))).toBe(false);
    expect(existsSync(join(target, 'node_modules', monaco.root, 'loader.js'))).toBe(true);
    for (const relative of Object.values(vendor)) expect(existsSync(join(target, 'node_modules', relative)), relative).toBe(true);
    expect(existsSync(join(target, 'node_modules/other'))).toBe(false);
  });

  it('names each vendor package once, with its scope, for the worker image to leave out', () => {
    expect(vendorPackages()).toEqual(expect.arrayContaining(['monaco-editor', 'dompurify', '@xterm/xterm', '@xterm/addon-fit']));
    expect(new Set(vendorPackages()).size).toBe(vendorPackages().length);
    for (const name of vendorPackages()) expect(name).not.toMatch(/\/(dist|lib|min|css)\b/);
  });

  it('names a missing file instead of staging an incomplete UI', () => {
    expect(() => stageUi(join(temp(), 'ui'), temp())).toThrow(/control-ui is missing/);
  });
});
