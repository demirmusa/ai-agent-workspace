import { dialog, ipcMain, Notification, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { testConnection } from './connection-session.js';
import { ConnectionError, LOCAL_CONNECTION, type ConnectionInput, type DesktopConnections } from './connections.js';
import { desktopLanguage, setDesktopLanguage } from './desktop-language.js';
import { refreshTray } from './tray.js';
import { trustedSender, windows } from './window-registry.js';
import { changeZoom, loadZoom, zoomState } from './window-zoom.js';

/** The connection owner and the switch that reloads the windows (main.ts). */
export interface ConnectionControls { connections: DesktopConnections; switchConnection: (id: string) => Promise<void> }

/** The language of a native dialog: the one the page passes, else the one it reported (desktop-language.ts). */
const english = (options: Record<string, unknown>): boolean => (options.language ?? desktopLanguage()) === 'en';
const objectInput = (input: unknown, label: string): Record<string, unknown> => {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error(`Invalid ${label}.`);
  return input as Record<string, unknown>;
};
const connectionId = (value: unknown): string => {
  if (typeof value !== 'string' || !value || value.length > 80) throw new Error('Invalid connection.');
  return value;
};
/** A refused connection reaches the page as its code, which the interface translates; other errors stay errors. */
async function connectionResult<T>(work: () => Promise<T>): Promise<T | { error: string }> {
  try { return await work(); } catch (error) { if (error instanceof ConnectionError) return { error: error.code }; throw error; }
}

/** Main-process side of the preload bridge (preload.cts); every channel validates its sender and input. */
export function registerIpcHandlers(openProjectWindow: (projectId: string) => void, { connections, switchConnection }: ConnectionControls): void {
  const notifiedQuestions = new Set<string>();
  const notifications = new Set<Notification>();
  let pickerBusy = false;

  ipcMain.handle('aiws:notify-question', async (event: IpcMainInvokeEvent, input: unknown) => {
    const owner = trustedSender(event, 'notification');
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid notification.');
    const fields = input as Record<string, unknown>;
    for (const [key, limit] of [['id', 160], ['taskId', 160], ['title', 240], ['body', 1000]] as const) {
      if (typeof fields[key] !== 'string' || !fields[key] || fields[key].length > limit) throw new Error('Invalid notification.');
    }
    if (!Notification.isSupported()) return false;
    const id = fields.id as string;
    if (notifiedQuestions.has(id)) return true;
    const notification = new Notification({ title: fields.title as string, body: fields.body as string });
    notifiedQuestions.add(id);
    if (notifiedQuestions.size > 1000) notifiedQuestions.delete(notifiedQuestions.values().next().value!);
    notifications.add(notification);
    notification.on('click', () => {
      if (owner.isDestroyed() || !windows.has(owner)) return;
      if (owner.isMinimized()) owner.restore();
      owner.show(); owner.focus(); owner.webContents.send('aiws:open-question', { taskId: fields.taskId, questionId: id });
    });
    notification.on('close', () => notifications.delete(notification));
    notification.on('failed', () => { notifications.delete(notification); notifiedQuestions.delete(id); });
    notification.show();
    return true;
  });

  ipcMain.handle('aiws:choose-project-directory', async (event: IpcMainInvokeEvent, input: unknown) => {
    const owner = trustedSender(event, 'directory picker');
    // A client folder is not necessarily available on a remote/Docker backend.
    if (connections.target().kind === 'remote') return { canceled: false, unsupported: true, reason: 'remote-backend' };
    if (input !== undefined && (!input || typeof input !== 'object' || Array.isArray(input))) throw new Error('Directory picker options must be an object.');
    const options = (input ?? {}) as Record<string, unknown>;
    if (Object.keys(options).some((key) => !['defaultPath', 'language'].includes(key))) throw new Error('Unsupported directory picker option.');
    if (options.language !== undefined && options.language !== 'tr' && options.language !== 'en') throw new Error('Unsupported directory picker language.');
    let defaultPath: string | undefined;
    if (options.defaultPath !== undefined && options.defaultPath !== '') {
      if (typeof options.defaultPath !== 'string' || options.defaultPath.length > 4096 || options.defaultPath.includes('\0') || !isAbsolute(options.defaultPath)) throw new Error('Default directory must be an absolute path.');
      defaultPath = await realpath(options.defaultPath);
      if (!(await stat(defaultPath)).isDirectory()) throw new Error('Default path must be a directory.');
    }
    if (pickerBusy) throw new Error('Directory picker is already open.');
    pickerBusy = true;
    try {
      const result = await dialog.showOpenDialog(owner, { title: options.language === 'en' ? 'Choose project folder' : 'Proje klasörünü seç', properties: ['openDirectory'], ...(defaultPath ? { defaultPath } : {}) });
      if (result.canceled || !result.filePaths.length || !windows.has(owner)) return { canceled: true };
      const selected = result.filePaths[0]!;
      if (!isAbsolute(selected)) throw new Error('The selected directory must be an absolute path.');
      const path = await realpath(selected);
      if (!(await stat(path)).isDirectory()) throw new Error('The selected path is not a directory.');
      return { canceled: false, path };
    } finally { pickerBusy = false; }
  });

  ipcMain.handle('aiws:open-project-window', async (event: IpcMainInvokeEvent, input: unknown) => {
    trustedSender(event, 'menu');
    if (typeof input !== 'string' || !input || input.length > 160) throw new Error('Invalid project.');
    openProjectWindow(input);
  });

  ipcMain.handle('aiws:window-minimize', (event: IpcMainInvokeEvent) => { trustedSender(event, 'window').minimize(); });
  ipcMain.handle('aiws:window-toggle-maximize', (event: IpcMainInvokeEvent) => {
    const owner = trustedSender(event, 'window');
    if (owner.isMaximized()) owner.unmaximize(); else owner.maximize();
    return owner.isMaximized();
  });
  ipcMain.handle('aiws:window-close', (event: IpcMainInvokeEvent) => { trustedSender(event, 'window').close(); });
  ipcMain.handle('aiws:window-is-maximized', (event: IpcMainInvokeEvent) => trustedSender(event, 'window').isMaximized());
  ipcMain.handle('aiws:zoom-get', async (event: IpcMainInvokeEvent) => { trustedSender(event, 'zoom'); return zoomState(await loadZoom()); });
  ipcMain.handle('aiws:zoom-change', async (event: IpcMainInvokeEvent, input: unknown) => {
    trustedSender(event, 'zoom');
    if (input !== 'in' && input !== 'out' && input !== 'reset') throw new Error('Invalid zoom change.');
    return changeZoom(input);
  });

  // The interface language, for the text the main process draws itself (the tray menu).
  ipcMain.handle('aiws:language', async (event: IpcMainInvokeEvent, input: unknown) => {
    trustedSender(event, 'language');
    if (input !== 'tr' && input !== 'en') throw new Error('Unsupported language.');
    if (setDesktopLanguage(input)) refreshTray();
  });

  /**
   * Saved connections (connections.ts). The page never receives a token. A page can be a remote service's, so every
   * change is confirmed in a native dialog it cannot draw or click itself.
   */
  const confirm = async (owner: BrowserWindow, options: Record<string, unknown>, tr: [string, string, string], en: [string, string, string]): Promise<boolean> => {
    const [message, detail, action] = english(options) ? en : tr;
    const { response } = await dialog.showMessageBox(owner, { type: 'question', title: 'AIWS', message, detail, buttons: [action, english(options) ? 'Cancel' : 'Vazgeç'], defaultId: 0, cancelId: 1, noLink: true });
    return response === 0;
  };
  // The reply goes to a page the switch replaces, so a switch reports its own failure.
  const reload = (switching: Promise<void>, options: Record<string, unknown>): void => {
    void switching.catch(error => dialog.showErrorBox(english(options) ? 'Could not switch the connection' : 'Bağlantı değiştirilemedi', error instanceof Error ? error.message : String(error)));
  };
  ipcMain.handle('aiws:connections-list', async (event: IpcMainInvokeEvent) => { trustedSender(event, 'connections'); return connections.list(); });
  ipcMain.handle('aiws:connections-test', async (event: IpcMainInvokeEvent, input: unknown) => {
    const owner = trustedSender(event, 'connections'), fields = objectInput(input, 'connection');
    return connectionResult(async () => {
      const probe = connections.probe({ ...fields, ...(fields.id === undefined ? {} : { id: connectionId(fields.id) }) } as ConnectionInput);
      // A remote service's page can call the bridge too. Without asking it may test only the addresses saved here, so
      // it cannot make this computer probe others (its local network, for example).
      if (connections.target().kind !== 'local' && !connections.known(probe.url)) {
        const ok = await confirm(owner, fields,
          ['Bu adres test edilsin mi?', `${probe.url.href}\n\nBu sayfa başka bir AIWS servisinden geliyor. Adresi kendin girdiysen test et.`, 'Test et'],
          ['Test this address?', `${probe.url.href}\n\nThis page comes from another AIWS service. Test only if you entered the address yourself.`, 'Test']);
        if (!ok) return { canceled: true };
      }
      return testConnection(probe);
    });
  });
  ipcMain.handle('aiws:connections-save', async (event: IpcMainInvokeEvent, input: unknown) => {
    const owner = trustedSender(event, 'connections'), fields = objectInput(input, 'connection');
    const id = fields.id === undefined ? undefined : connectionId(fields.id);
    return connectionResult(async () => {
      // Validates first, so the dialog only asks about a connection that can be saved, and shows it as it will be stored.
      const { name, url } = connections.validate({ ...fields, ...(id ? { id } : {}) } as ConnectionInput);
      const pin = typeof fields.certificateFingerprint === 'string' ? fields.certificateFingerprint.trim() : '';
      const extra = [pin && (english(fields) ? `Trusted certificate: ${pin}` : `Güvenilen sertifika: ${pin}`), fields.allowInsecureHttp === true && url.startsWith('http:') && (english(fields) ? 'Unencrypted HTTP: the token and the pages can be read on the network.' : 'Şifresiz HTTP: anahtar ve sayfalar ağda okunabilir.')].filter(Boolean).join('\n');
      const ok = await confirm(owner, fields,
        [id ? 'Bağlantı değiştirilsin mi?' : 'Bağlantı kaydedilsin mi?', `${name}\n${url}${extra ? `\n\n${extra}` : ''}`, 'Kaydet'],
        [id ? 'Change this connection?' : 'Save this connection?', `${name}\n${url}${extra ? `\n\n${extra}` : ''}`, 'Save']);
      if (!ok) return { canceled: true };
      const saved = await connections.save({ ...fields, ...(id ? { id } : {}) } as ConnectionInput);
      refreshTray();
      // The active connection changed under the windows: they reload on its new address, token or certificate.
      if (connections.list().active === saved.id && !connections.overridden()) reload(switchConnection(saved.id), fields);
      return { saved };
    });
  });
  ipcMain.handle('aiws:connections-remove', async (event: IpcMainInvokeEvent, input: unknown) => {
    const owner = trustedSender(event, 'connections'), fields = objectInput(input, 'connection'), id = connectionId(fields.id);
    return connectionResult(async () => {
      const name = connections.name(id);
      if (name === undefined) return { error: 'not-found' };
      const active = connections.list().active === id;
      const ok = await confirm(owner, fields, ['Bağlantı silinsin mi?', `${name}${active ? '\n\nPencereler bu bilgisayardaki servise döner.' : ''}`, 'Sil'], ['Remove this connection?', `${name}${active ? '\n\nThe windows return to the service on this computer.' : ''}`, 'Remove']);
      if (!ok) return { canceled: true };
      await connections.remove(id);
      refreshTray();
      if (active && !connections.overridden()) reload(switchConnection(LOCAL_CONNECTION), fields);
      return { removed: true };
    });
  });
  ipcMain.handle('aiws:connections-use', async (event: IpcMainInvokeEvent, input: unknown) => {
    const owner = trustedSender(event, 'connections'), fields = objectInput(input, 'connection'), id = connectionId(fields.id);
    return connectionResult(async () => {
      if (connections.overridden()) return { error: 'environment-override' };
      const name = id === LOCAL_CONNECTION ? (english(fields) ? 'This computer' : 'Bu bilgisayar') : connections.name(id);
      if (name === undefined) return { error: 'not-found' };
      const ok = await confirm(owner, fields, [`${name} bağlantısına geçilsin mi?`, 'Tüm pencereler bu servisle yeniden yüklenir. Bu bilgisayardaki servis arka planda çalışmaya devam eder.', 'Geç'], [`Switch to ${name}?`, 'Every window reloads on that service. The service on this computer keeps running in the background.', 'Switch']);
      if (!ok) return { canceled: true };
      // The reply would go to a page that is being replaced; the switch reports its own errors.
      reload(switchConnection(id), fields);
      return { switched: true };
    });
  });
}
