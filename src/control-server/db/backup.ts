/** The mandatory SQLite backup before a schema upgrade or the first compaction of legacy terminal replays. */
import { chmodSync, closeSync, fsyncSync, openSync, renameSync, rmSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';

export const MB = 1024 * 1024;
export const BACKUP_RESERVE = 64 * MB;
export const megabytes = (bytes: number): string => Number.isFinite(bytes) ? `${(bytes / MB).toFixed(1)} MB` : 'an unknown amount';

/** VACUUM INTO includes committed WAL data and omits free pages. Sync the complete file before publishing it. */
export function backupDatabase(db: DatabaseSync, target: string): void {
  const temporary = `${target}.tmp`;
  const clean = (): void => {
    for (const suffix of ['', '-journal', '-wal', '-shm']) rmSync(temporary + suffix, { force: true });
  };
  clean();
  try {
    db.prepare('VACUUM INTO ?').run(temporary);
    try { chmodSync(temporary, 0o600); } catch { /* A file system without POSIX modes. */ }
    const fd = openSync(temporary, 'r+');
    try { fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temporary, target);
  } catch (error) {
    try { clean(); } catch { /* Removed at the next attempt. */ }
    throw error;
  }
}
