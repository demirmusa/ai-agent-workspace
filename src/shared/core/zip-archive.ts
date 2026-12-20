import { execFileSync, spawn } from 'node:child_process';
import { closeSync, lstatSync, openSync, readdirSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { NATIVE_CONTRACT } from '../contract/native-contract.js';
import { NodeCommandRunner } from './command.js';
import { nativeBinary } from './native-binary.js';

/**
 * ZIP archives in and out (stored or deflated entries) and the checked file list of a folder to pack. Plugin packages
 * (control-server/plugin-archive.ts) and the run input remote workers download (control-server/service/run-transfer.ts) use
 * these. Entries are always files: a reader refuses symbolic links, encrypted entries and paths that leave the archive.
 * rust/crates/aiws-worker/src/archive.rs owns the ZIP format. Plugin paths also follow the manifest's rules.
 */
export interface ArchiveLimits { files: number; fileBytes: number; totalBytes: number }
/** A file of an archive; `executable` keeps the owner's execute bit. */
export interface ArchiveFile { content: Buffer; executable?: boolean }
/** Reports a refused archive; it never returns. */
export type ArchiveFailure = (message: string) => never;

// Windows cannot create these names (CON, NUL, COM1...), nor names ending in a dot or space.
const RESERVED_NAME = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\..*)?$|[. ]$/i;
const MIB = 1024 * 1024;
const TRANSFER = ['control', 'transfer'];
const PACK = [...TRANSFER, NATIVE_CONTRACT.transfer.packCommand];

/**
 * A relative file path inside an archive or folder, written with forward slashes, or undefined when it could leave it:
 * absolute paths, empty, `.` and `..` segments, names Windows cannot create and characters it forbids.
 */
export function archivePath(value: string): string | undefined {
  const path = value.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!path || isAbsolute(path) || path.startsWith('/') || /[\0:*?"<>|]/.test(path) || path.split('/').some((part) => !part || part === '..' || part === '.' || RESERVED_NAME.test(part))) return undefined;
  return path;
}

/**
 * Read a plugin ZIP through the worker's native reader. Each name precedes validation of the entry,
 * then its byte length, execute flag and raw contents. Nothing goes to disk during validation.
 */
export async function readZipEntries(data: Buffer, limits: ArchiveLimits, path: (name: string) => string, fail: ArchiveFailure): Promise<Map<string, ArchiveFile>> {
  const args = [data.length, limits.files, limits.fileBytes, limits.totalBytes].map(String);
  const child = spawn(nativeBinary(), [...TRANSFER, NATIVE_CONTRACT.transfer.unpackCommand, ...args], { windowsHide: true });
  let error: Error | undefined, diagnostic = '';
  const closed = new Promise<number | null>((resolve) => {
    child.once('error', (cause) => { error = cause; });
    child.once('close', resolve);
  });
  child.stderr.setEncoding('utf8').on('data', (text: string) => { diagnostic += text; });
  child.stdin.once('error', (cause) => { error ??= cause; });
  child.stdin.end(data);
  const chunks = child.stdout.iterator();
  let rest: Buffer = Buffer.alloc(0), truncated = false;
  // A pipe can split any field across chunks. Allocate only the current field, after the native size check.
  const take = async (length: number, optional = false): Promise<Buffer | undefined> => {
    const bytes = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      if (!rest.length) {
        const chunk = await chunks.next();
        if (chunk.done) { truncated = !optional || offset !== 0; return undefined; }
        rest = chunk.value;
      }
      const copied = rest.copy(bytes, offset);
      rest = rest.subarray(copied); offset += copied;
    }
    return bytes;
  };
  const files = new Map<string, ArchiveFile>();
  try {
    for (;;) {
      const header = await take(4, true);
      if (!header) break;
      const name = await take(header.readUInt32LE());
      if (!name) break;
      const stored = path(name.toString());
      const entry = await take(5);
      if (!entry) break;
      const content = await take(entry.readUInt32LE());
      if (!content) break;
      files.set(stored, { content, ...(entry[4] ? { executable: true } : {}) });
    }
    const code = await closed;
    if (code !== 0 && diagnostic) fail(diagnostic.trimEnd().replace(/^✗ /, ''));
    if (error) throw error;
    if (code !== 0 || truncated) fail('Cannot read ZIP archive.');
    return files;
  } finally {
    if (child.exitCode === null) { child.stdout.destroy(); child.kill(); }
    await closed;
  }
}

/** A checked source for the native writer in aiws-worker/src/archive/write.rs. Only names and sizes cross
 * the process boundary. The writer reads each file once and verifies that it still fits the checked size. */
export interface ArchiveSource { root: string; path: string; entry?: string; size: number; executable: boolean }
function manifest(files: readonly ArchiveSource[]): string {
  return files.map(({ root, path, entry, size, executable }) => JSON.stringify([entry ?? path, root, path, size, executable])).join('\n');
}

/** Small archives the offline plugin command returns as a Buffer. */
export function writeZipArchive(files: readonly ArchiveSource[], maxBuffer: number): Buffer {
  return execFileSync(nativeBinary(), PACK, { input: manifest(files), maxBuffer, windowsHide: true });
}

/** Run input downloads go straight to a private file. Its caller owns cleanup even on failure. */
export async function writeZipFile(files: readonly ArchiveSource[], path: string, timeoutMs: number): Promise<void> {
  const stdoutFd = openSync(path, 'wx', 0o600);
  try { await new NodeCommandRunner().run(nativeBinary(), PACK, { input: manifest(files), stdoutFd, timeoutMs }); }
  finally { closeSync(stdoutFd); }
}

/**
 * The files of a folder to pack, as relative paths with forward slashes and their execute bit. Symbolic links are
 * refused (`what` names the folder in the message), `.git` folders are skipped and the folder must fit `limits`.
 */
export function folderFiles(root: string, limits: ArchiveLimits, what: string, fail: ArchiveFailure): ArchiveSource[] {
  const files: ArchiveSource[] = []; let total = 0;
  const visit = (relative: string): void => {
    for (const entry of readdirSync(join(root, relative), { withFileTypes: true })) {
      const path = relative ? `${relative}/${entry.name}` : entry.name, info = lstatSync(join(root, path));
      if (info.isSymbolicLink()) fail(`${what} cannot contain symbolic links: ${path}`);
      if (info.isDirectory()) { if (entry.name !== '.git') visit(path); continue; }
      if (!info.isFile()) continue;
      if (info.size > limits.fileBytes) fail(`${path} is larger than ${limits.fileBytes / MIB} MiB.`);
      total += info.size; files.push({ root, path, size: info.size, executable: (info.mode & 0o100) !== 0 });
      if (files.length > limits.files || total > limits.totalBytes) fail(`${what} may hold at most ${limits.files} files and ${limits.totalBytes / MIB} MiB.`);
    }
  };
  visit(''); return files;
}
