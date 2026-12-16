import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';

/**
 * Encrypts small secrets at rest with AES-256-GCM: the one owner of how AIWS seals a value it keeps on disk (run
 * script parameters, team provider credentials). A sealed value is `iv.tag.data` in base64. `context` binds a value to
 * where it belongs (authenticated, not stored): a value copied to another place does not open there.
 */
export class SecretBox {
  private cached: Buffer | undefined;
  /** `key` returns the 32-byte key; it is asked once, on the first use. */
  constructor(private readonly key: () => Buffer) {}

  /** A box whose key is the random key in `path` (created 0600 on first use), or one derived from `secret` when given. */
  static fromKeyFile(path: string, secret?: string): SecretBox {
    return new SecretBox(() => secret ? createHash('sha256').update(secret, 'utf8').digest() : keyFile(path));
  }

  seal(text: string, context?: string): string {
    const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', this.secret(), iv);
    if (context !== undefined) cipher.setAAD(Buffer.from(context, 'utf8'));
    const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
    return [iv, cipher.getAuthTag(), data].map((part) => part.toString('base64')).join('.');
  }

  /** The text of a sealed value; throws when it was sealed with another key or context, or was changed. */
  open(sealed: string, context?: string): string {
    const [iv, tag, data] = sealed.split('.').map((part) => Buffer.from(part, 'base64'));
    if (!iv || !tag || !data) throw new Error('Not a sealed value.');
    const decipher = createDecipheriv('aes-256-gcm', this.secret(), iv);
    if (context !== undefined) decipher.setAAD(Buffer.from(context, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  }

  private secret(): Buffer { return this.cached ??= this.key(); }
}

/** The random 32-byte key kept in `path`, created (0600) when it does not exist yet. */
function keyFile(path: string): Buffer {
  // 'wx' never replaces a key another request created a moment earlier; replacing it would make sealed values unreadable.
  try { writeFileSync(path, randomBytes(32).toString('base64'), { mode: 0o600, flag: 'wx' }); try { chmodSync(path, 0o600); } catch { /* Best effort on Windows. */ } }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  return Buffer.from(readFileSync(path, 'utf8').trim(), 'base64');
}
