import { cpSync, existsSync, mkdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { defaultControlDataDir } from '../shared/core/paths.js';

/**
 * The browser profile of the desktop app (storage, HTTP cache, GPU caches). Started as `electron dist/desktop-app/main.js`
 * the app has no name of its own, so Electron would use the generic `%APPDATA%\Electron` folder that every unpackaged
 * Electron app on the machine shares; two apps writing one cache corrupt it ("disk_cache ... Critical error found -8").
 * The profile therefore lives next to the service's own data.
 */
export const desktopProfileDir = (): string => join(defaultControlDataDir(), 'desktop');

/** Browser storage the interface keeps its settings in; copied once from the old shared profile, never moved. */
const STORAGE_DIRECTORIES = ['Local Storage', 'Session Storage', 'IndexedDB'];
/** Disposable caches: deleting them loses nothing, the next start rebuilds them. */
export const CACHE_DIRECTORIES = ['Cache', 'Code Cache', 'GPUCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'GrShaderCache', 'ShaderCache', 'GPUPersistentCache'];
const RUNNING_MARKER = 'aiws-running';

/** Creates the profile; on its first creation copies the interface's storage from the old shared profile. */
export function prepareProfile(profile: string, legacyProfile: string | undefined): void {
  if (existsSync(profile)) return;
  mkdirSync(profile, { recursive: true });
  if (!legacyProfile) return;
  for (const name of STORAGE_DIRECTORIES) {
    const source = join(legacyProfile, name);
    try { if (existsSync(source)) cpSync(source, join(profile, name), { recursive: true }); } catch { /* A locked file only costs UI preferences. */ }
  }
}

/**
 * Marks the profile as in use and returns whether the previous run ended without closing it (killed or crashed). Such a
 * run can leave a half-written cache behind, so its caches are deleted before Chromium opens them. Call only while
 * holding the single-instance lock, before the app is ready.
 */
export function recoverUncleanExit(profile: string): boolean {
  const marker = join(profile, RUNNING_MARKER);
  const unclean = existsSync(marker);
  if (unclean) for (const name of CACHE_DIRECTORIES) rmSync(join(profile, name), { recursive: true, force: true });
  writeFileSync(marker, String(process.pid));
  return unclean;
}

/** Records a clean exit: the caches were closed properly. */
export function markCleanExit(profile: string): void {
  try { unlinkSync(join(profile, RUNNING_MARKER)); } catch { /* Already gone. */ }
}
