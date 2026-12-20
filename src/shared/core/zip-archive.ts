import { execFileSync } from 'node:child_process';
import { closeSync, lstatSync, openSync, readdirSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { crc32, inflateRawSync } from 'node:zlib';
import { NATIVE_CONTRACT } from '../contract/native-contract.js';
import { NodeCommandRunner } from './command.js';
import { nativeBinary } from './native-binary.js';

/**
 * ZIP archives in and out (stored or deflated entries) and the checked file list of a folder to pack. Plugin packages
 * (control-server/plugin-archive.ts) and the run input remote workers download (control-server/service/run-transfer.ts) use
 * these. Entries are always files: a reader refuses symbolic links, encrypted entries and paths that leave the archive.
 * The native binary reads the run input with the same rules (rust/crates/aiws-worker/src/archive.rs); the shared vectors
 * archive-paths.json and zip-archives.json in shared/contract/vectors run against both readers.
 */
export interface ArchiveLimits { files: number; fileBytes: number; totalBytes: number }
/** A file of an archive; `executable` keeps the owner's execute bit. */
export interface ArchiveFile { content: Buffer; executable?: boolean }
/** Reports a refused archive; it never returns. */
export type ArchiveFailure = (message: string) => never;

// Windows cannot create these names (CON, NUL, COM1...), nor names ending in a dot or space.
const RESERVED_NAME = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\..*)?$|[. ]$/i;
const MIB = 1024 * 1024;
const PACK = ['control', 'transfer', NATIVE_CONTRACT.transfer.packCommand];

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
 * Reads a ZIP archive into path → file. `path` checks each entry's name (archivePath, or a stricter rule of the caller)
 * and returns the path to store it under. The declared sizes are checked against `limits` before anything is inflated,
 * and inflation stops at the declared size, so a ZIP bomb stops at the per-file limit.
 */
export function readZipEntries(data: Buffer, limits: ArchiveLimits, path: (name: string) => string, fail: ArchiveFailure): Map<string, ArchiveFile> {
  let end = -1;
  for (let offset = data.length - 22; offset >= Math.max(0, data.length - 65_557); offset--) if (data.readUInt32LE(offset) === 0x06054b50) { end = offset; break; }
  if (end < 0) fail('The file is not a ZIP archive.');
  const count = data.readUInt16LE(end + 10), directoryOffset = data.readUInt32LE(end + 16);
  if (count === 0xffff || directoryOffset === 0xffffffff) fail('ZIP64 archives are not supported.');
  if (count > limits.files) fail(`An archive may contain at most ${limits.files} files.`);
  const files = new Map<string, ArchiveFile>(); let offset = directoryOffset, total = 0;
  for (let index = 0; index < count; index++) {
    if (offset + 46 > data.length || data.readUInt32LE(offset) !== 0x02014b50) fail('The ZIP central directory is damaged.');
    const flags = data.readUInt16LE(offset + 8), method = data.readUInt16LE(offset + 10), compressed = data.readUInt32LE(offset + 20), size = data.readUInt32LE(offset + 24);
    const checksum = data.readUInt32LE(offset + 16), nameLength = data.readUInt16LE(offset + 28), extraLength = data.readUInt16LE(offset + 30), commentLength = data.readUInt16LE(offset + 32), attributes = data.readUInt32LE(offset + 38), local = data.readUInt32LE(offset + 42);
    const name = data.subarray(offset + 46, offset + 46 + nameLength).toString(flags & 0x800 ? 'utf8' : 'latin1').replace(/\\/g, '/');
    offset += 46 + nameLength + extraLength + commentLength;
    if (name.endsWith('/') || name.startsWith('__MACOSX/')) continue;
    if (flags & 1) fail('Encrypted ZIP entries are not supported.');
    const mode = attributes >>> 16;
    if ((mode & 0o170000) === 0o120000) fail(`ZIP entry ${name} is a symbolic link.`);
    const stored = path(name);
    if (files.has(stored)) fail(`ZIP entry ${stored} appears twice.`);
    if (size > limits.fileBytes) fail(`${stored} is larger than ${limits.fileBytes / MIB} MiB.`);
    total += size; if (total > limits.totalBytes) fail(`An archive may hold at most ${limits.totalBytes / MIB} MiB.`);
    if (local + 30 > data.length || data.readUInt32LE(local) !== 0x04034b50) fail('A ZIP entry header is damaged.');
    const start = local + 30 + data.readUInt16LE(local + 26) + data.readUInt16LE(local + 28), raw = data.subarray(start, start + compressed);
    if (method !== 0 && method !== 8) fail(`ZIP entry ${stored} uses an unsupported compression method.`);
    let content: Buffer;
    try { content = method === 0 ? Buffer.from(raw) : inflateRawSync(raw, { maxOutputLength: Math.max(size, 1) }); } catch { return fail(`ZIP entry ${stored} is damaged.`); }
    if (content.length !== size || crc32(content) !== checksum) fail(`ZIP entry ${stored} is damaged.`);
    files.set(stored, { content, ...((mode & 0o111) && (mode & 0o170000) === 0o100000 ? { executable: true } : {}) });
  }
  return files;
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
