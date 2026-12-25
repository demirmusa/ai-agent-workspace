import { app, BrowserWindow, dialog, shell, Notification, nativeImage, safeStorage, type Session } from 'electron';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ErrorLog } from '../control-server/error-log.js';
import { defaultControlDataDir } from '../shared/core/paths.js';
import { appIcon } from './app-icon.js';
import { applyConnection } from './connection-session.js';
import { DesktopConnections, LOCAL_CONNECTION, type ConnectionTarget } from './connections.js';
import { localized } from './desktop-language.js';
import { registerIpcHandlers } from './ipc-handlers.js';
import { DESKTOP_SERVICE_PORT, startOwnedService, type OwnedService } from './service-host.js';
import { APP_USER_MODEL_ID, installShortcuts, removeStaleElectronShortcut, writeIcon } from './shortcuts.js';
import { createTray, hasTray, refreshTray } from './tray.js';
import { desktopProfileDir, markCleanExit, prepareProfile, recoverUncleanExit } from './user-data.js';
import { isRendererOrigin, primaryWindow, setRendererOrigin, trackWindow, untrackWindow, windows } from './window-registry.js';
import { changeZoom, loadZoom, zoomFactor, zoomShortcut } from './window-zoom.js';

let server: OwnedService | null = null;
let serviceStartup: Promise<void> | undefined;
let closing = false;
let backgroundNoticeShown = false;
const startHidden = process.argv.includes('--hidden');
const securedSessions = new Set<Session>();
/** Service crashes, renderer crashes and frozen windows go to the same errors.log as the service's own errors. */
const errorLog = new ErrorLog(defaultControlDataDir());
/** The service the windows show: this computer's own, a saved remote connection, or AIWS_CONTROL_URL. */
const connections = new DesktopConnections(safeStorage);
let connectionsLoaded: Promise<void> | undefined;

const showError = (title: string) => (error: unknown): void => dialog.showErrorBox(title, error instanceof Error ? error.message : String(error));

function showWindow(): void {
  const window = primaryWindow();
  if (!window) { openNewWindow(); return; }
  if (window.isMinimized()) window.restore();
  window.show(); window.focus();
}
function openNewWindow(projectId?: string): void {
  void createWindow(projectId).catch(showError('AIWS penceresi açılamadı'));
}

const sameOrigin = (value: string | undefined): boolean => {
  try { return isRendererOrigin(new URL(value ?? '').origin); } catch { return false; }
};

/**
 * Only writing to the clipboard (copy buttons) and the microphone (dictation, audio only) are granted, and only to
 * the control service's own pages. Checks compare against the current service origin, which changes after a restart
 * or a connection switch. The active connection's token and trusted certificate are applied by connection-session.ts.
 */
function secureSession(session: Session, target: ConnectionTarget): void {
  if (securedSessions.has(session)) return;
  securedSessions.add(session);
  applyConnection(session, target);
  // The page only learns "Failed to fetch"; Chromium's reason is known here. Requests the page cancels itself are not failures.
  session.webRequest.onErrorOccurred(details => {
    if (details.error === 'net::ERR_ABORTED' || !sameOrigin(details.url)) return;
    errorLog.write({ source: 'desktop', message: `Request failed: ${details.error}`, context: `${details.method} ${new URL(details.url).pathname}` });
  });
  session.setPermissionRequestHandler((_contents, permission, callback, details) => {
    const audioOnly = permission === 'media' && (details as { mediaTypes?: string[] } | undefined)?.mediaTypes?.every(type => type === 'audio') === true;
    // Full screen is what a video's own button asks for.
    callback(sameOrigin(details?.requestingUrl) && (permission === 'clipboard-sanitized-write' || permission === 'fullscreen' || audioOnly));
  });
  session.setPermissionCheckHandler((_contents, permission, requestingOrigin) =>
    sameOrigin(requestingOrigin) && (permission === 'clipboard-sanitized-write' || permission === 'fullscreen' || permission === 'media'));
}

/**
 * The local service is started once and restarted if it crashes; windows showing it reconnect to its new address. It
 * keeps running while the windows show a saved remote connection (local agents and GitHub polling continue); only
 * AIWS_CONTROL_URL replaces it.
 */
function ensureOwnedService(): Promise<void> {
  if (connections.overridden() || server) return Promise.resolve();
  // Extra windows can be requested before the first service is ready. They must all await the same startup.
  return serviceStartup ??= (async () => {
    const owned = await startOwnedService({ host: '127.0.0.1', port: DESKTOP_SERVICE_PORT });
    if (closing) { await owned.close(); throw new Error('AIWS is closing.'); }
    server = owned;
    owned.onUnexpectedExit?.((code) => {
      if (closing || server !== owned) return;
      errorLog.write({ source: 'desktop', message: `Control service exited unexpectedly (code ${code}); restarting it and reloading the windows.` });
      server = null;
      if (!windows.size) return;
      const current = [...windows];
      void ensureOwnedService().then(async () => {
        // Windows showing a remote connection stay where they are.
        if (closing || !server || connections.target().kind !== 'local') return;
        const url = new URL(server.url);
        setRendererOrigin(url.origin);
        await Promise.all(current.filter(item => windows.has(item) && !item.isDestroyed()).map(item => item.loadURL(url.href)));
      }).catch(showError('AIWS servisi yeniden başlatılamadı'));
    });
  })().finally(() => { serviceStartup = undefined; });
}

/** Reads the saved connections once, before the first window or tray menu needs them. */
function loadConnections(): Promise<void> { return connectionsLoaded ??= connections.load(); }

/** The address the windows load for a target; the local service is started first when they show it. */
async function connectionUrl(target: ConnectionTarget): Promise<URL> {
  if (target.kind === 'remote') {
    // The local service still starts, in the background, for the tray; a failure there must not block the remote window.
    if (target.source === 'saved') void ensureOwnedService().catch(error => errorLog.write({ source: 'desktop', message: `Local control service did not start: ${error instanceof Error ? error.message : String(error)}` }));
    return target.url;
  }
  await ensureOwnedService();
  return new URL(server!.url);
}

/**
 * Switches every window to another connection (`local` or a saved id): the trusted origin, the session's token and
 * certificate, then a reload. The local service keeps running either way.
 */
async function switchConnection(id: string): Promise<void> {
  await loadConnections();
  await connections.use(id);
  const target = connections.target(), url = await connectionUrl(target);
  setRendererOrigin(url.origin);
  for (const session of securedSessions) { applyConnection(session, target); await session.closeAllConnections?.(); }
  refreshTray();
  await Promise.all([...windows].filter(item => !item.isDestroyed()).map(item => item.loadURL(url.href)));
}

async function createWindow(projectId?: string): Promise<void> {
  if (process.platform === 'win32') app.setAppUserModelId(APP_USER_MODEL_ID);
  await loadConnections();
  const target = connections.target(), url = await connectionUrl(target);
  setRendererOrigin(url.origin);
  const page = new URL(url.href);
  if (projectId) page.searchParams.set('project', projectId);
  const zoom = await loadZoom();
  const window = new BrowserWindow({
    width: 1480,
    height: 940,
    minWidth: 620,
    minHeight: 500,
    title: 'AI Agent Workspace',
    icon: nativeImage.createFromBuffer(appIcon(256)),
    backgroundColor: '#1b1a1d',
    show: false,
    autoHideMenuBar: true,
    frame: false,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      spellcheck: true,
      zoomFactor: zoomFactor(zoom),
      preload: join(dirname(fileURLToPath(import.meta.url)), 'preload.cjs'),
    },
  });
  trackWindow(window);
  window.once('ready-to-show', () => { if (!startHidden || !hasTray() || windows.size > 1) window.show(); });
  window.on('close', (event) => {
    // The local service owns GitHub polling and agents; closing the window keeps them running in the tray.
    // Only the last window falls back to the tray; extra windows simply close.
    if (!hasTray() || closing || windows.size > 1) return;
    event.preventDefault(); window.hide();
    if (!backgroundNoticeShown && Notification.isSupported()) {
      backgroundNoticeShown = true;
      new Notification({ title: 'AIWS arka planda çalışıyor', body: 'GitHub işleri ve agentlar devam ediyor. Çıkmak için sistem tepsisindeki menüyü kullanın.' }).show();
    }
  });
  // The page blocks its unload while the file editor holds unsaved changes; Electron shows no prompt of its own, so the window asks.
  window.webContents.on('will-prevent-unload', (event) => {
    const leave = dialog.showMessageBoxSync(window, { type: 'question', buttons: ['Değişiklikleri sil', 'Vazgeç'], defaultId: 1, cancelId: 1, title: 'AIWS', message: 'Kaydedilmemiş değişiklikler var', detail: 'Editörde açık dosyalardaki kaydedilmemiş değişiklikler silinsin mi?' }) === 0;
    if (leave) event.preventDefault();
  });
  window.on('maximize', () => { if (!window.isDestroyed()) window.webContents.send('aiws:window-maximized', true); });
  window.on('unmaximize', () => { if (!window.isDestroyed()) window.webContents.send('aiws:window-maximized', false); });
  window.on('closed', () => untrackWindow(window));
  // A crashed page is reloaded instead of staying blank; it resumes an unsaved task draft from the service.
  let unresponsiveSince = 0;
  window.on('unresponsive', () => { unresponsiveSince = Date.now(); errorLog.write({ source: 'desktop', message: 'Window stopped responding.' }); });
  window.on('responsive', () => { if (unresponsiveSince) errorLog.write({ source: 'desktop', message: `Window responded again after ${Date.now() - unresponsiveSince} ms.` }); unresponsiveSince = 0; });
  window.webContents.on('render-process-gone', (_event, details) => {
    errorLog.write({ source: 'desktop', message: `Window renderer ended: ${details.reason} (exit code ${details.exitCode}).` });
    if (details.reason !== 'clean-exit' && !closing && !window.isDestroyed()) window.webContents.reload();
  });
  // Neither page links nor server redirects may take the privileged window to another origin.
  const blockForeign = (event: { preventDefault(): void }, destination: string) => { if (!sameOrigin(destination)) event.preventDefault(); };
  window.webContents.on('will-navigate', blockForeign);
  window.webContents.on('will-redirect', blockForeign);
  window.webContents.setWindowOpenHandler(({ url: destination }) => {
    try {
      const external = new URL(destination);
      if ((external.protocol === 'https:' || external.protocol === 'http:') && !external.username && !external.password) void shell.openExternal(external.href);
      else if (external.protocol === 'mailto:' && external.pathname.trim().length > 0) void shell.openExternal(external.href);
    } catch { /* Invalid destinations are blocked. */ }
    return { action: 'deny' };
  });
  secureSession(window.webContents.session, target);
  window.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && input.shift && (input.control || input.meta) && !input.alt && input.key.toLowerCase() === 'n') { event.preventDefault(); openNewWindow(); }
    // Zoom keys replace the menu's, so the setting and the saved level always follow them.
    const change = zoomShortcut(input);
    if (change) { event.preventDefault(); void changeZoom(change); }
  });
  // A navigation (service restart, renderer reload) can reset the page's zoom; the saved level always wins.
  window.webContents.on('did-finish-load', () => { void loadZoom().then((percent) => { if (!window.isDestroyed()) window.webContents.setZoomFactor(zoomFactor(percent)); }); });
  window.webContents.on('will-attach-webview', event => event.preventDefault());
  await window.loadURL(page.href);
}

/** The tray's Connection submenu: this computer and the saved connections, the active one checked. */
function connectionMenu(): Array<{ label: string; checked: boolean; click: () => void }> {
  const view = connections.list();
  return [{ id: LOCAL_CONNECTION, name: localized('Bu bilgisayar', 'This computer') }, ...view.connections].map(item => ({
    label: item.name, checked: view.active === item.id,
    click: () => { if (view.active !== item.id) void switchConnection(item.id).catch(showError(localized('Bağlantı değiştirilemedi', 'Could not switch the connection'))); },
  }));
}

/** `--install-shortcuts` (run.ps1 -Install): add Start Menu and desktop shortcuts for this checkout, then leave. */
function installWindowsShortcuts(): void {
  const mainScript = fileURLToPath(import.meta.url);
  const iconPath = writeIcon(defaultControlDataDir(), appIcon(256));
  const folders = [join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs'), app.getPath('desktop')];
  const written = installShortcuts({ executable: process.execPath, mainScript, workingDirectory: join(dirname(mainScript), '..', '..'), iconPath }, folders, (path, options) => shell.writeShortcutLink(path, 'create', options));
  for (const path of written) console.log(`Shortcut: ${path}`);
  const stale = removeStaleElectronShortcut(folders[0]!, (path) => { try { return shell.readShortcutLink(path).appUserModelId; } catch { return undefined; } });
  if (stale) console.log(`Removed the old shortcut that hid the app in Windows search: ${stale}`);
}

if (process.argv.includes('--install-shortcuts')) {
  try { if (process.platform !== 'win32') throw new Error('Shortcuts are installed on Windows only.'); installWindowsShortcuts(); app.exit(0); }
  catch (error) { console.error(error instanceof Error ? error.message : String(error)); app.exit(1); }
} else {
  // The profile must be set before the single-instance lock, which is taken on it, and before Chromium opens its caches.
  const profile = desktopProfileDir();
  prepareProfile(profile, app.getPath('userData'));
  app.setPath('userData', profile);
  // After a key press Chromium holds a page's network results back until its next frame, so every terminal echo waited
  // up to a frame (8 ms on average) for nothing: the echo is the answer to that key. See "Terminal input latency" in
  // wiki/Development.md.
  app.commandLine.appendSwitch('disable-features', 'DeferRendererTasksAfterInput');

  if (!app.requestSingleInstanceLock()) {
    // Leave at once: quit() would still start the GPU process, which opens the running instance's GPU cache.
    app.exit(0);
  } else {
    if (recoverUncleanExit(profile)) errorLog.write({ source: 'desktop', message: 'The previous run did not exit cleanly; its browser caches were cleared.' });
    app.on('will-quit', () => markCleanExit(profile));
    registerIpcHandlers(openNewWindow, { connections, switchConnection });
    // A second launch opens another window on the same service rather than only focusing the first.
    app.on('second-instance', () => { if (windows.size && ![...windows].some(item => !item.isDestroyed() && item.isVisible())) showWindow(); else openNewWindow(); });
    app.whenReady().then(async () => {
      await loadConnections();
      // AIWS_CONTROL_URL replaces the local service, so there is nothing to keep running in the tray.
      if (!connections.overridden()) createTray({ showWindow, openNewWindow: () => openNewWindow(), connections: connectionMenu });
      return createWindow();
    }).catch((error: unknown) => {
      showError('AIWS başlatılamadı')(error);
      app.quit();
    });
    app.on('activate', () => { if (!windows.size) openNewWindow(); });
    app.on('window-all-closed', () => { if (process.platform !== 'darwin' && !hasTray()) app.quit(); });
    app.on('before-quit', event => {
      if ((server || serviceStartup) && !closing) {
        event.preventDefault();
        closing = true;
        const started = serviceStartup ? serviceStartup.catch(() => {}) : Promise.resolve();
        void started.then(() => server?.close()).catch(showError('AIWS servisi kapatılamadı')).finally(() => app.quit());
      }
    });
  }
}
