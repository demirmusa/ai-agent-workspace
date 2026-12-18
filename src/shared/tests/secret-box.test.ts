import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SecretBox } from '../core/secret-box.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const folder = (): string => { const root = mkdtempSync(join(tmpdir(), 'aiws-secret-box-')); roots.push(root); return root; };

describe('SecretBox', () => {
  it('seals with a random key kept in a 0600 file, and opens with the same file only', () => {
    const root = folder(), path = join(root, 'test.key'), box = SecretBox.fromKeyFile(path);
    const sealed = box.seal('sk-secret-value');
    expect(sealed).not.toContain('sk-secret-value');
    expect(sealed.split('.')).toHaveLength(3);
    expect(box.seal('sk-secret-value')).not.toBe(sealed);
    expect(SecretBox.fromKeyFile(path).open(sealed)).toBe('sk-secret-value');
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(Buffer.from(readFileSync(path, 'utf8'), 'base64')).toHaveLength(32);
    expect(() => SecretBox.fromKeyFile(join(folder(), 'other.key')).open(sealed)).toThrow();
  });

  it('binds a value to its context and derives the key from a secret when one is given', () => {
    const root = folder(), box = SecretBox.fromKeyFile(join(root, 'unused.key'), 'a-secret-of-at-least-32-characters!!');
    const sealed = box.seal('team-a-key', 'team_a\nANTHROPIC_API_KEY');
    expect(box.open(sealed, 'team_a\nANTHROPIC_API_KEY')).toBe('team-a-key');
    // Copied to another team or variable, it does not open.
    expect(() => box.open(sealed, 'team_b\nANTHROPIC_API_KEY')).toThrow();
    expect(() => box.open(sealed, 'team_a\nOPENAI_API_KEY')).toThrow();
    expect(() => box.open(sealed)).toThrow();
    // The same secret opens it again; no key file was written.
    expect(SecretBox.fromKeyFile(join(root, 'unused.key'), 'a-secret-of-at-least-32-characters!!').open(sealed, 'team_a\nANTHROPIC_API_KEY')).toBe('team-a-key');
    expect(() => readFileSync(join(root, 'unused.key'))).toThrow();
    expect(() => box.open('not sealed')).toThrow();
  });
});
