import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeZipArchive, type ArchiveFile } from '../../core/zip-archive.js';

/** Build small fixtures with the production writer. An intentionally invalid ZIP name must never
 * become a filesystem path, so every fixture file gets its own numeric name. */
export function zipFixture(files: ReadonlyMap<string, Buffer | ArchiveFile>): Buffer {
  const root = mkdtempSync(join(tmpdir(), 'aiws-zip-'));
  try {
    return writeZipArchive([...files].map(([entry, file], index) => {
      const path = String(index), { content, executable } = Buffer.isBuffer(file) ? { content: file, executable: false } : file;
      writeFileSync(join(root, path), content);
      return { root, path, entry, size: content.length, executable: !!executable };
    }), 1024 * 1024);
  } finally { rmSync(root, { recursive: true, force: true }); }
}
