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

export function createTray(actions: { showWindow: () => void; openNewWindow: () => void }): void {
  if (tray || process.env.AIWS_CONTROL_URL) return;
  try {
    startAtLoginByDefault();
    tray = new Tray(nativeImage.createFromBuffer(appIcon()));
    tray.setToolTip('AI Agent Workspace · arka planda çalışır');
    const menu = () => Menu.buildFromTemplate([
      { label: 'AI Agent Workspace\'i göster', click: actions.showWindow },
      { label: 'Yeni pencere', click: actions.openNewWindow },
      { label: 'Bilgisayar açılınca başlat', type: 'checkbox', checked: app.getLoginItemSettings(loginItem()).openAtLogin,
        click: (item) => { app.setLoginItemSettings({ openAtLogin: item.checked, ...loginItem() }); tray?.setContextMenu(menu()); } },
      { type: 'separator' },
      { label: 'Çıkış (agentları durdurur)', click: () => app.quit() },
    ]);
    tray.setContextMenu(menu());
    tray.on('click', actions.showWindow);
  } catch { tray = null; }
}
