import { app, Menu, nativeImage, Tray } from 'electron';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appIcon } from './app-icon.js';

let tray: Tray | null = null;

/** True while the tray icon exists: the local service then keeps running with every window closed. */
export const hasTray = (): boolean => tray !== null;

/** Login launches reopen this exact entry point hidden, so agents and schedules keep running while the computer is on. */
function loginItem(): { path: string; args: string[] } {
  const entry = fileURLToPath(new URL('./main.js', import.meta.url));
  return { path: process.execPath, args: app.isPackaged ? ['--hidden'] : [entry, '--hidden'] };
}

/**
 * The installed app starts with the computer unless the user turned it off: the first launch turns it on once and
 * leaves a marker, so a later choice in the tray menu is never overridden.
 */
function startAtLoginByDefault(): void {
  if (!app.isPackaged) return;
  const marker = join(app.getPath('userData'), 'login-item-default');
  if (existsSync(marker)) return;
  try { app.setLoginItemSettings({ openAtLogin: true, ...loginItem() }); writeFileSync(marker, new Date().toISOString()); } catch { /* Retried on the next launch. */ }
}

/** A connection the windows can show (connections.ts); the active one is checked. */
export interface TrayConnection { label: string; checked: boolean; click: () => void }
let rebuild: (() => void) | null = null;

/** Rebuilds the menu after something it shows changed (the active connection, the saved list). */
export function refreshTray(): void { rebuild?.(); }

export function createTray(actions: { showWindow: () => void; openNewWindow: () => void; connections: () => TrayConnection[] }): void {
  if (tray) return;
  try {
    startAtLoginByDefault();
    tray = new Tray(nativeImage.createFromBuffer(appIcon()));
    tray.setToolTip('AI Agent Workspace · arka planda çalışır');
    const menu = () => Menu.buildFromTemplate([
      { label: 'AI Agent Workspace\'i göster', click: actions.showWindow },
      { label: 'Yeni pencere', click: actions.openNewWindow },
      { label: 'Bağlantı', submenu: actions.connections().map(item => ({ label: item.label, type: 'radio' as const, checked: item.checked, click: item.click })) },
      { label: 'Bilgisayar açılınca başlat', type: 'checkbox', checked: app.getLoginItemSettings(loginItem()).openAtLogin,
        click: (item) => { app.setLoginItemSettings({ openAtLogin: item.checked, ...loginItem() }); tray?.setContextMenu(menu()); } },
      { type: 'separator' },
      { label: 'Çıkış (agentları durdurur)', click: () => app.quit() },
    ]);
    rebuild = () => tray?.setContextMenu(menu());
    rebuild();
    tray.on('click', actions.showWindow);
  } catch { tray = null; rebuild = null; }
}
