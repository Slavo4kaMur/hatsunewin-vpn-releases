'use strict';

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const {
  app,
  BrowserWindow,
  Menu,
  Tray,
  dialog,
  ipcMain,
  nativeImage,
  powerMonitor,
  shell,
} = require('electron');

const CONFIG = require('./config');
const { Store } = require('./store');
const { Api } = require('./api');
const { Core, sleep } = require('./core');
const { SysProxy } = require('./sysproxy');
const { isElevated } = require('./elevation');
const service = require('./service');
const { Updater } = require('./updater');

const ARGS = new Set(process.argv.slice(1).filter((arg) => arg.startsWith('--')));
const SELFTEST = ARGS.has('--selftest');

let store = null;
let api = null;
let core = null;
let sysProxy = null;
let win = null;
let tray = null;
let quitting = false;
let cleanupDone = false;
let refreshTimer = null;
let statsTimer = null;
let busy = false;
let updater = null;
let logStop = null;
let lastTraffic = null;
let settingsVersion = 1;

const state = {
  ready: false,
  connected: false,
  mode: 'proxy',
  routeOverride: null,
  safe: false,
  elevated: false,
  installing: false,
  coreVersion: null,
  configVersion: null,
  traffic: null,
  update: null,
  error: null,
};

const APP_DIR = path.join(__dirname, '..');
const ROOT_DIR = path.join(__dirname, '..', '..');
const RENDERER_DIR = path.join(APP_DIR, 'renderer');
const ASSETS_DIR = path.join(ROOT_DIR, 'assets');

/** В собранном приложении assets лежат вне asar, иначе PowerShell не увидит файл. */
function unpackedPath(file) {
  return file.replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
}


function userDataDir() {
  const dir = app.getPath('userData');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function publicStatus() {
  return {
    ready: state.ready,
    connected: state.connected,
    mode: state.mode,
    routeOverride: state.routeOverride,
    safe: state.safe,
    elevated: state.elevated,
    busy,
    installing: state.installing,
    proxyPort: CONFIG.PROXY_PORT,
    configVersion: state.configVersion,
    coreVersion: state.coreVersion,
    coreRunning: core ? core.running : false,
    traffic: state.traffic,
    update: state.update,
    error: state.error,
    server: store.get('server') || null,
    autoConnect: Boolean(store.get('autoConnect')),
    autostart: Boolean(store.get('autostart')),
    user: store.get('user') || null,
    settings: store.settings,
    settingsVersion,
    appVersion: CONFIG.APP_VERSION,
    site: CONFIG.SITE_URL,
    lastMode: store.get('lastMode') || 'proxy',
    updateChannel: store.get('updateChannel') || 'release',
  };
}

function broadcast() {
  if (win && !win.isDestroyed()) {
    win.webContents.send('vpn:status', publicStatus());
  }
  updateTray();
}

function setError(message) {
  state.error = message || null;
  broadcast();
}

async function requireAuth() {
  if (!store.get('token') || !store.get('user')) {
    throw new Error('Не удалось получить данные.');
  }
}

async function loadConfig({ tun, safe, route = null }) {
  const res = await api.config({ tun, safe, etag: null, route });
    if (!res.text) throw new Error('Сервер вернул пустой ответ.');
  core.writeConfig(res.text);
  core.etag = res.etag;
  state.configVersion = res.version;
  state.safe = Boolean(safe);
  store.set('configVersion', res.version);
  return res;
}

  /** Другой TUN (например, Clash Verge) может конфликтовать с нашим и ломать доступ к сети. */
async function ensureNoForeignTun({ silent }) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const found = await core.foreignTun();
    if (!found) return;
    const where = `${found.name} (${found.description})`;
    if (silent) {
    throw new Error(`Обнаружен другой VPN с активным TUN: ${where}. Отключите его TUN и попробуйте снова.`);
    }
    const answer = await dialog.showMessageBox(win, {
      type: 'warning',
    title: 'Обнаружен другой VPN с TUN',
    message: `Уже активен другой TUN: ${where}`,
      detail:
      'Два TUN-адаптера одновременно конфликтуют, из-за этого может пропасть доступ к сети. ' +
      'Отключите TUN в другом VPN (например, в Clash Verge) или закройте его, затем повторите попытку.',
    buttons: ['Повторить попытку', 'Отмена'],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    });
  if (answer.response !== 0) throw new Error('TUN не включён: отключите другой VPN с активным TUN.');
  }
  throw new Error('TUN не включён: другой VPN с активным TUN всё ещё работает.');
}

async function connect(mode, { silent = false, route = null } = {}) {
  if (busy) throw new Error('Подключение уже выполняется.');
  await requireAuth();
  if (!['proxy', 'tun'].includes(mode)) throw new Error('Недопустимый режим подключения.');
  const routeOverride = route === 'include' ? 'include' : null;
  if (mode === 'tun') await ensureNoForeignTun({ silent });

  if (mode === 'tun') {
    const coreBin = await core.ensureCore();
    const serviceBundled = unpackedPath(path.join(ASSETS_DIR, 'service', 'hwvpn-service.exe'));
    if (!(await service.isReady(coreBin, serviceBundled))) {
      if (silent) throw new Error('Служба TUN не установлена. Включите TUN вручную, чтобы установить службу.');
      const answer = await dialog.showMessageBox(win, {
        type: 'question',
        title: 'Требуется служба TUN',
        message: 'Для режима TUN нужен драйвер HatsuneWin VPN. Требуется однократная установка.',
        detail: 'Сейчас появится запрос Windows (UAC) — подтвердите его. Если отклонить, режим TUN не будет включён. После установки TUN работает без повторных запросов.',
        buttons: ['Установить', 'Отмена'],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      });
      if (answer.response !== 0) throw new Error('Для TUN нужна служба. Включение отменено.');
      busy = true;
      state.installing = true;
      state.error = null;
      broadcast();
      let installed;
      try {
        installed = await service.install({ serviceExeBundled: serviceBundled, coreBin, logDir: core.workDir });
      } finally {
        state.installing = false;
        busy = false;
        broadcast();
      }
      if (!installed.ok) throw new Error(installed.error || 'Не удалось установить службу TUN.');
    }
  }

  busy = true;
  state.error = null;
  broadcast();
  try {
    if (mode === 'tun') {
      await sysProxy.disable();
    }

    let loaded = await loadConfig({ tun: mode === 'tun', safe: false, route: routeOverride });
    try {
      const started = await core.start({ tun: mode === 'tun' });
      state.coreVersion = started.version;
    } catch (err) {
    // Сборка mihomo не поддерживает xhttp в этой конфигурации; совместимость не ломаем.
      const tail = core.logTail(6);
      await loadConfig({ tun: mode === 'tun', safe: true, route: routeOverride });
      try {
        const started = await core.start({ tun: mode === 'tun' });
        state.coreVersion = started.version;
        state.safe = true;
      } catch (retryError) {
        await core.stop({ silent: true });
        throw new Error((retryError.message || String(retryError)) + '\n' + (tail || ''));
      }
    }

    if (mode === 'proxy') {
      const proxied = await sysProxy.enable();
      if (!proxied.ok) {
        await core.stop({ silent: true });
    throw new Error(proxied.error || 'Не удалось применить системный прокси.');
      }
    }

    state.connected = true;
    state.mode = mode;
    state.routeOverride = routeOverride;
    store.patch({ lastMode: routeOverride === 'include' ? 'tun-whitelist' : mode, pendingConnect: null });
    startTimers();
    const snapshot = await core.snapshot();
    if (snapshot) state.traffic = withSpeed(snapshot);
    broadcast();
    return { connected: true, mode, version: state.configVersion, source: loaded.source };
  } catch (err) {
    state.connected = false;
    state.error = err.message || String(err);
    broadcast();
    throw err;
  } finally {
    busy = false;
    broadcast();
  }
}

async function disconnect() {
  stopTimers();
  stopLogStream();
  if (core) await core.stop({ silent: true });
  if (sysProxy) await sysProxy.disable();
  state.connected = false;
  state.traffic = null;
  state.error = null;
  store.set('pendingConnect', null);
  broadcast();
  return { connected: false };
}

async function refreshConfig({ restart = false } = {}) {
  if (!state.connected) return { changed: false };
  const tun = state.mode === 'tun';
  const res = await api.config({ tun, safe: state.safe, etag: core.etag, route: state.routeOverride });
  if (res.status === 304) {
    return { changed: false, version: state.configVersion };
  }
  if (!res.text) return { changed: false };
  core.writeConfig(res.text);
  core.etag = res.etag;
  state.configVersion = res.version;
  store.set('configVersion', res.version);

  let reloaded = false;
  if (!restart && core.running) {
    reloaded = await core.reload();
  }
  if (!reloaded && core.running) {
    const wasSafe = state.safe;
    try {
      await core.start({ tun });
      state.coreVersion = CONFIG.MIHOMO.version;
    } catch (err) {
      if (!wasSafe) {
        await loadConfig({ tun, safe: true, route: state.routeOverride });
        await core.start({ tun });
        state.safe = true;
      } else {
        throw err;
      }
    }
  }
  broadcast();
  return { changed: true, version: res.version };
}

async function saveSettings(patch) {
  // После смены сети пересоздаём и применяем заново нужный режим. применяем заново нужный режим.
    // routeOverride не мешает режиму TUN с белым списком.
  if (patch && Object.prototype.hasOwnProperty.call(patch, 'mode')) {
    state.routeOverride = null;
  }
  const current = { ...store.settings, ...(patch || {}) };
  const res = await api.putSettings(current);
  store.settings = res.settings;
  settingsVersion += 1;
  broadcast();
  if (state.connected) {
    try {
      await refreshConfig({ restart: true });
    } catch (err) {
      setError('Подключение установлено, но применить режим не удалось: ' + err.message);
    }
  }
  return { settings: res.settings, configVersion: res.config_version, settingsVersion };
}

function stopTimers() {
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = null;
  if (statsTimer) clearInterval(statsTimer);
  statsTimer = null;
}

  /** После сна Windows сетевой стек в TUN может зависнуть: переподнимаем по событию сети. */
async function reconnectAfterSleep() {
  if (!state.connected || busy) return;
  const mode = state.mode;
  const route = state.routeOverride;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      await disconnect();
      await sleep(2000);
      await connect(mode, { silent: true, route });
      return;
    } catch (err) {
      if (attempt === 3) setError('После сна подключение не восстановилось: ' + err.message);
      else await sleep(5000);
    }
  }
}

function startTimers() {
  stopTimers();
  refreshTimer = setInterval(async () => {
    try {
      await refreshConfig();
    } catch (err) {
    setError('Не удалось обновить конфиг: ' + err.message);
    }
  }, CONFIG.CONFIG_INTERVAL_MIN * 60 * 1000);

  lastTraffic = null;
  statsTimer = setInterval(async () => {
    if (!state.connected || !core || !core.running) return;
    const snap = await core.snapshot();
    if (snap) state.traffic = withSpeed(snap);
    broadcast();
  }, 2000);
}

  /** Обновляем конфиг (узлы/правила) на лету без заметного разрыва трафика. */
function withSpeed(snap) {
  const now = Date.now();
  if (lastTraffic) {
    const dt = (now - lastTraffic.time) / 1000;
    if (dt > 0) {
      snap.speedDown = Math.max(0, (snap.down - lastTraffic.down) / dt);
      snap.speedUp = Math.max(0, (snap.up - lastTraffic.up) / dt);
    }
  }
  lastTraffic = { time: now, down: snap.down, up: snap.up };
  return snap;
}

function stopLogStream() {
  if (logStop) logStop();
  logStop = null;
}

async function validateSession() {
  if (!store.get('token') || !store.get('user')) return;
  try {
    const res = await api.request('/api/app/me', { timeout: 6000, retries: 0 });
    store.patch({
      user: res.user,
      settings: res.settings || store.settings,
      ...(res.config_version ? { configVersion: res.config_version } : {}),
      ...(res.server ? { server: res.server } : {}),
    });
    state.configVersion = res.config_version || state.configVersion;
    settingsVersion += 1;
  } catch (err) {
    if (err.status === 401) {
      store.patch({ token: null, user: null });
      state.error = null;
    } else if (err.status === 403) {
      state.error = err.message || 'Связь не восстановилась после смены сети.';
    }
      // при обновлении тоже сохраняем маршрутный режим
  }
}

async function login(loginName, password) {
  const res = await api.login(loginName, password);
  store.patch({
    token: res.token,
    user: res.user,
    settings: res.settings,
    server: res.server || store.get('server'),
    configVersion: res.config_version || null,
  });
  state.configVersion = res.config_version || null;
  settingsVersion += 1;
  state.error = null;
  broadcast();
  return { user: res.user, settings: res.settings, configVersion: res.config_version };
}

async function logout() {
  await disconnect();
  store.patch({ token: null, user: null });
  broadcast();
  return { ok: true };
}

  // ---------- Трей и окно ----------

function iconPath() {
  const candidates = [
    path.join(ASSETS_DIR, 'icon.ico'),
    path.join(ASSETS_DIR, 'icon.png'),
  ];
  return candidates.find((item) => fs.existsSync(item)) || null;
}

function createWindow() {
  win = new BrowserWindow({
    width: 1040,
    height: 700,
    minWidth: 900,
    minHeight: 620,
    show: false,
    frame: false,
    backgroundColor: '#0b0716',
    title: 'HatsuneWin VPN',
    icon: iconPath() || undefined,
    webPreferences: {
      preload: path.join(APP_DIR, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });

  win.loadFile(path.join(RENDERER_DIR, 'index.html'));
  win.once('ready-to-show', () => {
    if (!SELFTEST) win.show();
  });
  win.on('close', (event) => {
    if (!quitting) {
      event.preventDefault();
      win.hide();
    }
  });
  win.on('closed', () => {
    win = null;
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });
}

function trayImage() {
  const icon = iconPath();
  if (!icon) return nativeImage.createEmpty();
  const image = nativeImage.createFromPath(icon);
  if (image.isEmpty()) return nativeImage.createEmpty();
  const size = image.getSize();
  if (size.width > 32) return image.resize({ width: 24, height: 24 });
  return image;
}

function updateTray() {
  if (!tray) return;
  const status = state.connected ? (state.mode === 'tun' ? 'TUN активен' : 'Прокси активен') : 'Отключено';
  tray.setToolTip(`HatsuneWin VPN — ${status}`);
  const items = [
    { label: win && win.isVisible() ? 'Скрыть окно' : 'Показать окно', click: toggleWindow },
    { type: 'separator' },
  ];
  if (state.connected) {
    items.push({ label: 'Отключиться', click: () => disconnect().catch((err) => setError(err.message)) });
  } else {
    items.push({
      label: 'Подключиться (Proxy)',
      click: () => connect('proxy').catch((err) => setError(err.message)),
    });
    items.push({
      label: 'Подключиться (TUN)',
      click: () => connect('tun').catch((err) => setError(err.message)),
    });
  }
  items.push({ type: 'separator' });
  items.push({ label: 'Сайт', click: () => shell.openExternal(CONFIG.SITE_URL) });
  items.push({
    label: 'Выход',
    click: () => {
      quitting = true;
      app.quit();
    },
  });
  tray.setContextMenu(Menu.buildFromTemplate(items));
}

function toggleWindow() {
  if (!win) {
    createWindow();
    return;
  }
  if (win.isVisible()) {
    win.hide();
  } else {
    win.show();
    win.focus();
  }
}

function createTray() {
  const image = trayImage();
  tray = new Tray(image);
  tray.on('click', toggleWindow);
  tray.on('double-click', toggleWindow);
  updateTray();
}

function setupIpc() {
  const handle = (channel, fn) => {
    ipcMain.handle(channel, async (_event, ...args) => {
      try {
        return { ok: true, data: await fn(...args) };
      } catch (err) {
        return { ok: false, error: err.message || String(err), status: err.status || 0 };
      }
    });
  };

  handle('auth:login', (loginName, password) => login(String(loginName || ''), String(password || '')));
  handle('auth:logout', () => logout());
  handle('auth:state', () => ({
    user: store.get('user') || null,
    settings: store.settings,
    status: publicStatus(),
  }));

  handle('vpn:status', () => publicStatus());
  handle('vpn:connect', (mode) => {
    if (mode === 'tun-whitelist') return connect('tun', { route: 'include' });
    return connect(mode === 'tun' ? 'tun' : 'proxy');
  });
  handle('vpn:disconnect', () => disconnect());
  handle('vpn:refresh', async () => {
    const info = await api.refreshSubscription();
    const result = await refreshConfig({ restart: true });
    return { ...result, subscription: info.subscription || null };
  });
  handle('vpn:apply', async () => refreshConfig({ restart: true }));
  handle('vpn:servers', async () => {
    const res = await api.servers();
    return { servers: res.servers || [], source: res.source, version: res.version };
  });
  handle('vpn:select-node', async (name) => {
    if (!core || !core.running) throw new Error('Ядро не запущено.');
    const node = String(name || '').trim();
    if (!node) throw new Error('Укажите имя сервера.');
    await core.request('/proxies/Proxy', { method: 'PUT', body: { name: node }, timeout: 5000 });
    const group = await core.request('/proxies/Proxy', { timeout: 5000 });
    if (group && group.now !== node) throw new Error('Не удалось переключить сервер.');
    await core.request('/connections', { method: 'DELETE', timeout: 5000 });
    state.traffic = await core.snapshot();
    broadcast();
    return { node };
  });

  handle('settings:save', (patch) => saveSettings(patch));
  handle('settings:prefs', (patch) => {
    if (patch && 'autoConnect' in patch) {
      store.set('autoConnect', Boolean(patch.autoConnect));
    }
    broadcast();
    return { autoConnect: Boolean(store.get('autoConnect')) };
  });
  handle('settings:autostart', (enabled) => {
    app.setLoginItemSettings({ openAtLogin: Boolean(enabled), path: process.execPath });
    store.set('autostart', Boolean(enabled));
    broadcast();
    return { enabled: Boolean(enabled) };
  });

  handle('processes:list', () => listProcesses());

  handle('app:open-site', () => shell.openExternal(CONFIG.SITE_URL));
  handle('app:open-donate', () => shell.openExternal(CONFIG.DONATE_URL));
  handle('app:open-folder', () => shell.openPath(core ? core.workDir : userDataDir()));
  handle('app:open-download', () => shell.openExternal(CONFIG.SITE_URL));

  handle('updater:check', () => (updater ? updater.check() : { status: 'disabled' }));
  handle('updater:channel', async (channel) => {
    const next = channel === 'dev' ? 'dev' : 'release';
    store.set('updateChannel', next);
    if (updater) updater.setChannel(next);
    broadcast();
    // trigger a check on the new channel
    if (updater) updater.check().catch(() => null);
    return { channel: next };
  });
  handle('updater:install', () => {
    if (!updater) throw new Error('Обновление доступно только в установленной версии приложения.');
    quitting = true;
    updater.install();
    return { ok: true };
  });

  handle('diag:health', () => api.request('/api/app/health', { timeout: 60000, retries: 1 }));
  handle('diag:delay-group', async (group, url) => {
    if (!core || !core.running) throw new Error('Ядро не запущено.');
    const res = await core.groupDelay(group || 'Proxy', url || CONFIG.SERVICE_CHECKS[0].url, 5000);
    return Object.entries(res || {}).map(([name, delay]) => ({ name, delay: Number(delay) || 0 }));
  });
  handle('diag:delay-services', async () => {
    if (!core || !core.running) throw new Error('Ядро не запущено.');
    const checks = await Promise.all(
      CONFIG.SERVICE_CHECKS.map(async (item) => {
        try {
          const delay = await core.delay('Proxy', item.url, 5000);
          return { id: item.id, name: item.name, delay };
        } catch (err) {
          return { id: item.id, name: item.name, delay: 0, error: 'нет ответа' };
        }
      })
    );
    return checks;
  });
  handle('logs:start', (level) => {
    stopLogStream();
    const allowed = ['debug', 'info', 'warning', 'error', 'silent'];
    const lvl = allowed.includes(level) ? level : 'info';
    if (!core || !core.running) {
      return { running: false, tail: core ? core.logTail(120) : '' };
    }
    logStop = core.streamLogs(lvl, (entry) => {
      if (win && !win.isDestroyed()) win.webContents.send('logs:line', entry);
    });
    return { running: true };
  });
  handle('logs:stop', () => {
    stopLogStream();
    return { ok: true };
  });
  handle('app:log', () => (core ? core.logTail(40) : ''));
  handle('app:quit', async () => {
    quitting = true;
    app.quit();
    return { ok: true };
  });
  handle('window:action', (action) => {
    if (!win) return { ok: true };
    if (action === 'minimize') win.minimize();
    else if (action === 'hide') win.hide();
    else if (action === 'close') win.close();
    return { ok: true };
  });
}

function listProcesses() {
  return new Promise((resolve, reject) => {
    const command = [
      "$ErrorActionPreference='SilentlyContinue';",
      'Get-Process | Where-Object { $_.ProcessName } |',
      "Select-Object ProcessName, Id, @{n='Path';e={$_.Path}}, @{n='Title';e={$_.MainWindowTitle}} |",
      'ConvertTo-Json -Compress',
    ].join(' ');
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command],
      { windowsHide: true, timeout: 30000, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err && !stdout) {
          reject(new Error(stderr || err.message));
          return;
        }
        let rows = [];
        try {
          rows = JSON.parse((stdout || '').trim() || '[]');
        } catch (parseError) {
          reject(new Error('Не удалось загрузить список процессов.'));
          return;
        }
        if (!Array.isArray(rows)) rows = [rows];
        const map = new Map();
        for (const row of rows) {
          const name = String(row.ProcessName || '').trim();
          if (!name) continue;
          const key = name.toLowerCase();
          const title = String(row.Title || '').trim();
          const file = String(row.Path || '').trim();
          const existing = map.get(key);
          if (!existing) {
            map.set(key, {
              name: name.endsWith('.exe') ? name : name + '.exe',
              path: file,
              title,
              visible: Boolean(title),
            });
          } else {
            if (!existing.path && file) existing.path = file;
            if (!existing.title && title) {
              existing.title = title;
              existing.visible = true;
            }
          }
        }
        const items = [...map.values()];
        items.sort((a, b) => {
          if (a.visible !== b.visible) return a.visible ? -1 : 1;
          return a.name.localeCompare(b.name, 'ru');
        });
        resolve(items);
      }
    );
  });
}

function onUpdaterChange(payload) {
  const busyNow = state.update && (state.update.status === 'progress' || state.update.status === 'ready');
  if (payload.status === 'disabled' || payload.status === 'none') {
    if (!busyNow) state.update = null;
  } else if (payload.status === 'checking') {
    if (!busyNow) state.update = { status: 'checking' };
  } else {
    state.update = { ...payload, latest: payload.latest || (state.update && state.update.latest) || null };
  }
  broadcast();
}

async function bootstrap() {
  state.elevated = await isElevated();
  store = new Store(userDataDir());
  api = new Api(store);
  core = new Core({
    dir: userDataDir(),
    store,
    api,
    onLog: (line) => {
      if (win && !win.isDestroyed()) win.webContents.send('vpn:log', line);
    },
  });
  sysProxy = new SysProxy(store);
  await sysProxy.restoreOnStartup();

  // Перед запуском отключаем сторонние TUN-адаптеры, которые могут мешать
  // соединению. Оставляем только наш сервис HatsuneTun.
  try {
    if (await service.isRunning()) await service.request('cleanup', 20000);
  } catch (err) {
    // Только если он действительно был активен
  }

  const lastMode = store.get('lastMode');
  if (lastMode === 'tun-whitelist') {
    state.mode = 'tun';
    state.routeOverride = 'include';
  } else if (lastMode === 'tun') {
    state.mode = 'tun';
    state.routeOverride = null;
  } else {
    state.mode = 'proxy';
    state.routeOverride = null;
  }
  state.configVersion = store.get('configVersion') || null;
  state.ready = true;

  await validateSession();

  setupIpc();
  createWindow();
  createTray();
  broadcast();
  updater = new Updater(onUpdaterChange, store.get('updateChannel') || 'release');
  powerMonitor.on('resume', () => {
    setTimeout(() => reconnectAfterSleep().catch(() => null), 5000);
  });
  if (!SELFTEST) {
    setTimeout(() => updater.check().catch(() => null), 6000);
    setInterval(() => updater.check().catch(() => null), 6 * 60 * 60 * 1000);
  }

  if (SELFTEST) {
    await runSelftest();
    return;
  }

  if (store.get('autoConnect') && store.get('token') && store.get('user')) {
    setTimeout(() => {
      connect(state.mode, { silent: true, route: state.routeOverride }).catch((err) => setError(err.message));
    }, 1200);
  }
}

async function runSelftest() {
  const results = [];
  const logFile = path.join(userDataDir(), 'selftest.log');
  const write = (line) => {
    try {
      fs.appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`, 'utf8');
    } catch (err) {
        // Не критично
    }
    console.log(line);
  };
  fs.writeFileSync(logFile, `SELFTEST start (elevated=${state.elevated})\n`, 'utf8');
  const watchdog = setTimeout(() => {
    write('SELFTEST TIMEOUT');
    app.exit(2);
  }, 180000);

  const step = async (name, fn) => {
    write('STEP ' + name + ' ...');
    try {
      const detail = await fn();
      results.push({ name, ok: true, detail });
      write(`OK   ${name}${detail ? ' :: ' + String(detail).slice(0, 200) : ''}`);
    } catch (err) {
      results.push({ name, ok: false, error: err.message || String(err) });
      write(`FAIL ${name} :: ${err.message || err}`);
    }
  };

  write('SELFTEST elevated: ' + state.elevated);
  await step('ping', async () => (await api.ping()).service);
  await step('login', async () => {
    const loginName = process.env.HW_LOGIN;
    const password = process.env.HW_PASSWORD;
    if (loginName && password) {
      const res = await login(loginName, password);
      return res.user.nickname;
    }
    if (!store.get('token')) throw new Error('Нет токена. Передайте HW_LOGIN и HW_PASSWORD.');
    return 'Используется сохранённый токен.';
  });
  await step('me', async () => (await api.me()).user.nickname);
  await step('update-check', async () => (await api.checkUpdate()).latest);
  await step('config', async () => {
    const res = await loadConfig({ tun: false, safe: false });
    return `version=${res.version} source=${res.source} proxies=${res.proxies}`;
  });
  await step('core-ensure', async () => {
    const bin = await core.ensureCore();
    return path.basename(bin);
  });
  await step('core-start', async () => {
    const res = await core.start({ tun: false });
    return res.version;
  });
  await step('core-health', async () => {
    const info = await core.health();
  if (!info) throw new Error('Подключение не выполнено.');
    return info.version;
  });
  await step('core-snapshot', async () => {
    const snap = await core.snapshot();
  if (!snap) throw new Error('Нет данных от контроллера.');
    return `node=${snap.node} groups=${snap.nodes}`;
  });
  await step('core-stop', async () => {
    await core.stop();
  if (core.running) throw new Error('Ядро уже остановлено.');
  return 'Отключено.';
  });
  await step('sysproxy-snapshot', async () => {
    const snap = await sysProxy.snapshot();
  if (!snap) throw new Error('Не удалось получить состояние после запуска.');
    return `ProxyEnable=${snap.ProxyEnable}`;
  });

  clearTimeout(watchdog);
  const failed = results.filter((item) => !item.ok);
  write('SELFTEST RESULT ' + JSON.stringify({ ok: failed.length === 0, failed: failed.length, results }));
  setTimeout(() => app.exit(failed.length ? 1 : 0), 300);
}

  // ---------- Запуск ----------

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) {
      win.show();
      win.focus();
    }
  });

  app.whenReady().then(bootstrap).catch((err) => {
    console.error('bootstrap failed:', err);
    dialog.showErrorBox('HatsuneWin VPN', err.message || String(err));
    app.quit();
  });

  app.on('window-all-closed', () => {
  // Принудительно сброс и выход
  });

  app.on('before-quit', (event) => {
    quitting = true;
    if (cleanupDone) return;
    event.preventDefault();
    stopTimers();
    stopLogStream();
    Promise.resolve()
      .then(() => (core ? core.stop({ silent: true }) : null))
      .then(() => (sysProxy ? sysProxy.disable() : null))
      .catch(() => null)
      .finally(() => {
        cleanupDone = true;
        app.exit(0);
      });
  });
}
