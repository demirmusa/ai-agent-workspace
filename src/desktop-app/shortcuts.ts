import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** The Windows identity of the app: the taskbar groups a pinned shortcut and the running window by it. */
export const APP_USER_MODEL_ID = 'com.aiws.control-center';
export const SHORTCUT_NAME = 'AI Agent Workspace';

/** Wraps one PNG in an ICO container (Windows Vista and later read PNG entries); shortcuts take no PNG icon. */
export function icoFromPng(png: Buffer, size: number): Buffer {
  const header = Buffer.alloc(22);
  header.writeUInt16LE(0, 0); header.writeUInt16LE(1, 2); header.writeUInt16LE(1, 4);
  header.writeUInt8(size >= 256 ? 0 : size, 6); header.writeUInt8(size >= 256 ? 0 : size, 7);
  header.writeUInt16LE(1, 10); header.writeUInt16LE(32, 12); header.writeUInt32LE(png.length, 14); header.writeUInt32LE(22, 18);
  return Buffer.concat([header, png]);
}

export interface ShortcutTarget { executable: string; mainScript: string; workingDirectory: string; iconPath: string }
export interface ShortcutWriter { (path: string, options: { target: string; args: string; cwd: string; icon: string; iconIndex: number; appUserModelId: string; description: string }): boolean }

/**
 * Writes the Start Menu and desktop shortcuts that launch this checkout's desktop app.
 * Returns the paths written; a shortcut Windows refused is reported as an error.
 */
export function installShortcuts(target: ShortcutTarget, folders: string[], write: ShortcutWriter): string[] {
  const options = { target: target.executable, args: `"${target.mainScript}"`, cwd: target.workingDirectory, icon: target.iconPath, iconIndex: 0, appUserModelId: APP_USER_MODEL_ID, description: SHORTCUT_NAME };
  return folders.map((folder) => {
    mkdirSync(folder, { recursive: true });
    const path = join(folder, `${SHORTCUT_NAME}.lnk`);
    if (!write(path, options)) throw new Error(`Windows could not write the shortcut ${path}.`);
    return path;
  });
}

/**
 * Electron adds a bare "Electron" Start Menu shortcut with the app's identity when it first shows a notification.
 * Windows lists one entry per identity, so that shortcut hid "AI Agent Workspace" and opened Electron without the app.
 * Only a shortcut carrying this app's identity is removed.
 */
export function removeStaleElectronShortcut(folder: string, identity: (path: string) => string | undefined): string | null {
  const path = join(folder, 'Electron.lnk');
  if (!existsSync(path) || identity(path) !== APP_USER_MODEL_ID) return null;
  rmSync(path); return path;
}

/** Writes the app icon as an ICO into a folder that a rebuild does not clear. */
export function writeIcon(directory: string, png: Buffer): string {
  mkdirSync(directory, { recursive: true });
  const path = join(directory, 'aiws.ico'); writeFileSync(path, icoFromPng(png, 256)); return path;
}
