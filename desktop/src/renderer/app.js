'use strict';

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];

const state = {
  status: null,
  settings: { mode: 'exclude', apps: [], domains: [], ips: [], direct_ru: true },
  servers: [],
  selectedMode: 'proxy',
  page: 'connect',
  saving: false,
  processes: [],
  processPicked: new Set(),
  logVisible: false,
  settingsVersion: 0,
  health: null,
};

const MODE_HINTS = {
  proxy: 'Proxy работает без прав администратора, но не все программы используют системный прокси.',
  tun: 'TUN направляет весь трафик системы через VPN. При первом включении может потребоваться подтверждение UAC.',
  'tun-whitelist': 'Через VPN идёт только выбранный трафик, остальное — напрямую. При первом включении может потребоваться подтверждение UAC.',
};

const CHANNEL_HINTS = {
  release: 'Release — стабильные версии для повседневного использования.',
  dev: 'Dev — ранние сборки с новыми функциями. Возможны нестабильные изменения.',
};

function show(element, visible = true) {
  if (!element) return;
  element.classList.toggle('hidden', !visible);
}

function toast(message, kind = 'ok', ttl = 3600) {
  if (!message) return;
  const node = document.createElement('div');
  node.className = `toast ${kind}`;
  node.textContent = message;
  $('#toasts').appendChild(node);
  setTimeout(() => {
    node.classList.add('fade');
    setTimeout(() => node.remove(), 260);
  }, ttl);
}

function fmtBytes(value) {
  const num = Number(value || 0);
  if (!num) return '0 Б';
  const units = ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ'];
  const power = Math.min(Math.floor(Math.log(num) / Math.log(1024)), units.length - 1);
  const size = num / Math.pow(1024, power);
  return `${size >= 100 || power === 0 ? Math.round(size) : size.toFixed(1)} ${units[power]}`;
}

function fmtRate(bytesPerSec) {
  const n = Number(bytesPerSec || 0);
  if (!n) return '';
  return fmtBytes(n) + '/с';
}

function fmtDays(status) {
  if (!status || !status.user) return '—';
  const user = status.user;
  if (user.is_admin || user.unlimited) return 'Без ограничений';
  if (!user.expires_at) return 'Без ограничений';
  const left = Number(user.days_left);
  if (Number.isFinite(left) && left >= 0) {
    if (left === 0) return 'Истекает сегодня';
    const mod10 = left % 10;
    const mod100 = left % 100;
    const word = (mod10 === 1 && mod100 !== 11) ? 'день' : ([2, 3, 4].includes(mod10) && ![12, 13, 14].includes(mod100)) ? 'дня' : 'дней';
    return `Осталось ${left} ${word}`;
  }
  return String(user.expires_at);
}

function normalizeAppName(name) {
  const text = String(name || '').trim();
  if (!text) return '';
  const base = text.replace(/\//g, '\\').split('\\').pop();
  if (!base) return '';
  return (base.includes('.') ? base : base + '.exe').toLowerCase();
}

function isIp(value) {
  return /^(\d{1,3}\.){3}\d{1,3}(\/\d{1,2})?$/.test(String(value || '').trim());
}

function showLogin(message) {
  show($('#login-view'), true);
  show($('#app-view'), false);
  const error = $('#login-error');
  if (message) {
    error.textContent = message;
    show(error, true);
  } else {
    show(error, false);
  }
  $('#title-status').classList.remove('on', 'busy');
  $('#title-status-text').textContent = 'Отключено';
  setTimeout(() => { const n = $('#login-name'); if (n) n.focus(); }, 60);
}

function showApp() {
  show($('#login-view'), false);
  show($('#app-view'), true);
  const user = state.status && state.status.user;
  if (user) {
    $('#user-name').textContent = user.nickname || 'Пользователь';
    $('#user-avatar').textContent = (user.nickname || 'H').slice(0, 1).toUpperCase();
    $('#user-days').textContent = fmtDays(state.status);
  }
  renderStatus();
  renderRoute();
  renderApps();
  renderSites();
  renderSettings();
  loadServers();
}

async function submitLogin(event) {
  event.preventDefault();
  const loginName = $('#login-name').value.trim();
  const password = $('#login-password').value;
  if (!loginName || !password) {
    showLogin('Введите логин и пароль.');
    return;
  }
  const button = $('#login-btn');
  button.disabled = true;
  button.textContent = 'Вход…';
  show($('#login-error'), false);
  try {
    await window.hw.auth.login(loginName, password);
    $('#login-password').value = '';
    const fresh = await window.hw.auth.state();
    applyStatus(fresh.status);
    showApp();
    toast('Добро пожаловать, ' + ((fresh.user && fresh.user.nickname) || loginName) + '.');
  } catch (err) {
    showLogin(err.message || 'Не удалось выполнить вход.');
  } finally {
    button.disabled = false;
    button.textContent = 'Войти';
  }
}

async function logout() {
  try {
    await window.hw.auth.logout();
    state.servers = [];
    showLogin();
  } catch (err) {
    toast(err.message || 'Не удалось выйти из аккаунта.', 'error');
  }
}

function applyStatus(status) {
  if (!status) return;
  state.status = status;
  if (!pendingSaves && status.settings && (status.settingsVersion || 0) > state.settingsVersion) {
    applySettings(status.settings, status.settingsVersion);
  }
  if (!state.status.connected) {
    // keep user's selected mode
  } else {
    state.selectedMode = status.mode === 'tun'
      ? (status.routeOverride === 'include' ? 'tun-whitelist' : 'tun')
      : 'proxy';
  }
  if (['tun', 'tun-whitelist', 'proxy'].includes(status.lastMode) && !state.status.connected) {
    state.selectedMode = status.lastMode;
  }
  renderStatus();
  renderSettings();
}

function applySettings(settings, version) {
  state.settings = {
    mode: settings.mode === 'include' ? 'include' : 'exclude',
    apps: Array.isArray(settings.apps) ? settings.apps : [],
    domains: Array.isArray(settings.domains) ? settings.domains : [],
    ips: Array.isArray(settings.ips) ? settings.ips : [],
    direct_ru: settings.direct_ru !== false,
  };
  if (version) state.settingsVersion = version;
  renderRoute();
  renderApps();
  renderSites();
}

function renderStatus() {
  const status = state.status;
  if (!status) return;
  const connected = Boolean(status.connected);
  const busy = Boolean(status.busy);
  const tun = status.mode === 'tun';
  const whitelist = tun && status.routeOverride === 'include';
  const modeLabel = tun ? (whitelist ? 'TUN (только выбранные)' : 'TUN') : 'Proxy';

  const titleStatus = $('#title-status');
  titleStatus.classList.toggle('on', connected);
  titleStatus.classList.toggle('busy', busy);
  $('#title-status-text').textContent = busy ? 'Подключение…' : connected ? `Подключено · ${modeLabel}` : 'Отключено';

  const ring = $('#status-ring');
  ring.classList.toggle('on', connected);
  const installing = Boolean(status.installing);
  $('#status-label').textContent = installing ? 'Установка службы' : busy ? 'Подключение' : connected ? 'Защита активна' : 'Отключено';
  $('#status-sub').textContent = installing
    ? 'Подтвердите запрос Windows (UAC).'
    : busy ? 'Пожалуйста, подождите…'
    : connected ? (tun ? (whitelist ? 'Через VPN идёт только выбранный трафик' : 'Весь трафик идёт через VPN') : 'Системный прокси активен')
    : 'Готово к подключению';

  $$('#mode-toggle button').forEach((button) => {
    button.classList.toggle('active', button.dataset.mode === state.selectedMode);
    button.disabled = busy;
  });
  $('#mode-hint').textContent = MODE_HINTS[state.selectedMode] || '';

  const connectButton = $('#connect-btn');
  connectButton.disabled = busy;
  connectButton.classList.toggle('danger', connected && !busy);
  connectButton.textContent = busy ? 'Подключение…' : connected ? 'Отключить' : 'Подключить';

  const traffic = status.traffic || null;
  $('#traffic-down').textContent = fmtBytes(traffic && traffic.down);
  $('#traffic-up').textContent = fmtBytes(traffic && traffic.up);
  const downRate = traffic && traffic.speedDown ? ' · ' + fmtRate(traffic.speedDown) : '';
  const upRate = traffic && traffic.speedUp ? ' · ' + fmtRate(traffic.speedUp) : '';
  $('#speed-down').textContent = 'Получено' + downRate;
  $('#speed-up').textContent = 'Отправлено' + upRate;
  $('#traffic-conn').textContent = String((traffic && traffic.connections) || 0);
  $('#config-version').textContent = status.configVersion || '—';
  $('#core-version').textContent = status.coreVersion || '—';
  $('#proxy-port').textContent = String(status.proxyPort || 7898);
  $('#elevated-state').textContent = status.elevated ? 'Администратор' : 'Обычный';
  $('#about-version').textContent = `HatsuneWin VPN ${status.appVersion || ''}`.trim();

  show($('#error-banner'), Boolean(status.error));
  if (status.error) $('#error-text').textContent = status.error;

  renderUpdate(status.update);

  const nodeSelect = $('#node-select');
  nodeSelect.disabled = !connected || !state.servers.length;
  if (connected && state.servers.length) {
    const current = (status.traffic && status.traffic.node) || state.servers[0].name;
    if (!nodeSelect.options.length || nodeSelect.options.length !== state.servers.length) {
      fillServers();
    }
    if (current) nodeSelect.value = current;
    const active = state.servers.find((item) => item.name === current);
    $('#server-meta').textContent = active
      ? `${(active.type || 'proxy').toUpperCase()}${active.network ? ' · ' + active.network : ''} · активен`
      : 'Сервер из подписки';
  } else {
    $('#server-meta').textContent = state.servers.length
      ? `Доступно серверов: ${state.servers.length}`
      : 'Подключитесь, чтобы увидеть активный сервер.';
  }

  if (state.status.user) {
    $('#user-name').textContent = state.status.user.nickname || 'Пользователь';
    $('#user-avatar').textContent = (state.status.user.nickname || 'H').slice(0, 1).toUpperCase();
    $('#user-days').textContent = fmtDays(state.status);
  }
}

function renderRoute() {
  const mode = state.settings.mode;
  $$('#route-modes .route-mode').forEach((button) => {
    button.classList.toggle('active', button.dataset.route === mode);
  });
  $('#route-badge').textContent = mode === 'include' ? 'Только выбранные — через VPN' : 'Всё через VPN, кроме выбранных';
  show($('#direct-ru-row'), mode === 'exclude');
  $('#direct-ru').checked = Boolean(state.settings.direct_ru);
}

function appIconColor(name) {
  let hash = 0;
  for (let i = 0; i < name.length; i += 1) hash = (hash * 31 + name.charCodeAt(i)) % 360;
  return `hsl(${hash}, 55%, 68%)`;
}

function renderApps() {
  const list = $('#apps-list');
  list.innerHTML = '';
  const apps = state.settings.apps || [];
  show($('#apps-empty'), apps.length === 0);
  apps.forEach((name, index) => {
    const item = document.createElement('li');
    item.className = 'item';
    const icon = document.createElement('span');
    icon.className = 'item-icon';
    icon.textContent = name.replace(/\.exe$/i, '').slice(0, 2) || '?';
    icon.style.color = appIconColor(name);
    const body = document.createElement('div');
    body.className = 'item-body';
    const title = document.createElement('b');
    title.textContent = name;
    body.appendChild(title);
    const remove = document.createElement('button');
    remove.className = 'item-remove';
    remove.type = 'button';
    remove.title = 'Удалить';
    remove.textContent = '×';
    remove.addEventListener('click', () => {
      savePatch({ apps: apps.filter((_, idx) => idx !== index) });
    });
    item.append(icon, body, remove);
    list.appendChild(item);
  });
}

function renderSites() {
  const list = $('#sites-list');
  list.innerHTML = '';
  const domains = state.settings.domains || [];
  const ips = state.settings.ips || [];
  const total = domains.length + ips.length;
  show($('#sites-empty'), total === 0);

  domains.forEach((name, index) => {
    const item = document.createElement('li');
    item.className = 'item';
    const icon = document.createElement('span');
    icon.className = 'item-icon';
    icon.textContent = 'WWW';
    const body = document.createElement('div');
    body.className = 'item-body';
    const title = document.createElement('b');
    title.textContent = name;
    const sub = document.createElement('small');
    sub.textContent = 'Домен и поддомены';
    body.append(title, sub);
    const remove = document.createElement('button');
    remove.className = 'item-remove';
    remove.type = 'button';
    remove.title = 'Удалить';
    remove.textContent = '×';
    remove.addEventListener('click', () => {
      savePatch({ domains: domains.filter((_, idx) => idx !== index) });
    });
    item.append(icon, body, remove);
    list.appendChild(item);
  });

  ips.forEach((name, index) => {
    const item = document.createElement('li');
    item.className = 'item';
    const icon = document.createElement('span');
    icon.className = 'item-icon';
    icon.textContent = 'IP';
    const body = document.createElement('div');
    body.className = 'item-body';
    const title = document.createElement('b');
    title.textContent = name;
    const sub = document.createElement('small');
    sub.textContent = name.includes('/') ? 'Подсеть' : 'IP-адрес';
    body.append(title, sub);
    const remove = document.createElement('button');
    remove.className = 'item-remove';
    remove.type = 'button';
    remove.title = 'Удалить';
    remove.textContent = '×';
    remove.addEventListener('click', () => {
      savePatch({ ips: ips.filter((_, idx) => idx !== index) });
    });
    item.append(icon, body, remove);
    list.appendChild(item);
  });
}

let saveQueue = Promise.resolve();
let pendingSaves = 0;

function savePatch(patch) {
  state.settings = { ...state.settings, ...patch };
  renderApps();
  renderSites();
  pendingSaves += 1;
  saveQueue = saveQueue.then(() => doSavePatch());
  return saveQueue;
}

async function doSavePatch() {
  const payload = { ...state.settings };
  try {
    const res = await window.hw.settings.save(payload);
    if (pendingSaves === 1) {
      applySettings(res.settings, res.settingsVersion);
    } else if (res.settingsVersion) {
      state.settingsVersion = res.settingsVersion;
    }
  } catch (err) {
    toast(err.message || 'Не удалось сохранить настройки.', 'error', 5000);
  } finally {
    pendingSaves -= 1;
  }
}

function renderProcesses() {
  const query = $('#process-search').value.trim().toLowerCase();
  const list = $('#process-list');
  list.innerHTML = '';
  const filtered = state.processes.filter((item) => {
    if (!query) return true;
    return item.name.toLowerCase().includes(query) || String(item.path || '').toLowerCase().includes(query) || String(item.title || '').toLowerCase().includes(query);
  });
  $('#process-count').textContent = `Показано ${filtered.length} из ${state.processes.length}`;
  filtered.slice(0, 400).forEach((proc) => {
    const key = proc.name.toLowerCase();
    const li = document.createElement('li');
    li.className = 'process-item';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = state.processPicked.has(key);
    box.addEventListener('change', () => { if (box.checked) state.processPicked.add(key); else state.processPicked.delete(key); });
    const body = document.createElement('div');
    body.className = 'p-name';
    const name = document.createElement('b');
    name.textContent = proc.name;
    const path = document.createElement('small');
    path.textContent = proc.path || (proc.title ? proc.title : 'Путь недоступен');
    body.append(name, path);
    li.append(box, body);
    if (proc.visible) {
      const badge = document.createElement('span');
      badge.className = 'p-badge';
      badge.textContent = 'Окно';
      li.appendChild(badge);
    }
    li.addEventListener('click', (event) => { if (event.target === box) return; box.checked = !box.checked; box.dispatchEvent(new Event('change')); });
    list.appendChild(li);
  });
}

async function openProcesses() {
  show($('#processes-modal'), true);
  state.processPicked = new Set((state.settings.apps || []).map((name) => name.toLowerCase()));
  $('#process-search').value = '';
  await loadProcesses();
}

async function loadProcesses() {
  $('#process-list').innerHTML = '';
  $('#process-count').textContent = 'Загрузка…';
  try {
    state.processes = await window.hw.processes();
    renderProcesses();
  } catch (err) {
    $('#process-count').textContent = 'Не удалось загрузить список';
    toast(err.message || 'Не удалось получить список процессов.', 'error');
  }
}

async function saveProcesses() {
  const picked = [...state.processPicked].filter(Boolean);
  show($('#processes-modal'), false);
  await savePatch({ apps: picked });
  toast('Список приложений обновлён.');
}

async function loadServers() {
  try {
    const res = await window.hw.vpn.servers();
    state.servers = res.servers || [];
    fillServers();
  } catch (err) {
    state.servers = [];
    fillServers();
  }
}

function fillServers() {
  const select = $('#node-select');
  const previous = select.value;
  select.innerHTML = '';
  if (!state.servers.length) {
    const option = document.createElement('option');
    option.value = '';
    option.textContent = 'Серверы не загружены';
    select.appendChild(option);
    return;
  }
  state.servers.forEach((server) => {
    const option = document.createElement('option');
    option.value = server.name;
    option.textContent = `${server.name} · ${(server.type || 'proxy').toUpperCase()}`;
    select.appendChild(option);
  });
  const current = (state.status && state.status.traffic && state.status.traffic.node) || previous;
  if (current && state.servers.some((item) => item.name === current)) select.value = current;
  select.disabled = !(state.status && state.status.connected);
}

async function toggleConnection() {
  if (!state.status || state.status.busy) return;
  const button = $('#connect-btn');
  button.disabled = true;
  try {
    if (state.status.connected) {
      await window.hw.vpn.disconnect();
      toast('VPN отключён.');
    } else {
      const result = await window.hw.vpn.connect(state.selectedMode);
      if (result && result.elevating) { toast('Запрошены права администратора…', 'ok', 5000); return; }
      toast(state.selectedMode === 'tun-whitelist' ? 'TUN подключён (только выбранные).' : state.selectedMode === 'tun' ? 'TUN подключён.' : 'Proxy подключён.');
      await loadServers();
    }
  } catch (err) {
    toast(err.message || 'Не удалось выполнить подключение.', 'error', 6000);
  } finally {
    button.disabled = false;
  }
}

async function switchMode(mode) {
  if (!state.status || state.status.busy) return;
  state.selectedMode = mode;
  renderStatus();
  if (!state.status.connected) return;
  try {
    const result = await window.hw.vpn.connect(mode);
    if (result && result.elevating) { toast('Запрошены права администратора…', 'ok', 5000); return; }
    toast(mode === 'tun-whitelist' ? 'Режим переключён на TUN (только выбранные).' : mode === 'tun' ? 'Режим переключён на TUN.' : 'Режим переключён на Proxy.');
    await loadServers();
  } catch (err) {
    toast(err.message || 'Не удалось переключить режим.', 'error', 6000);
  }
}

async function refreshConfig() {
  const button = $('#refresh-btn');
  button.disabled = true;
  button.textContent = 'Обновление…';
  try {
    const res = await window.hw.vpn.refresh();
    if (res && res.changed) toast('Конфигурация обновлена. Версия: ' + (res.version || 'новая') + '.');
    else toast('Конфигурация уже актуальна.');
    await loadServers();
  } catch (err) {
    toast(err.message || 'Не удалось обновить конфигурацию.', 'error', 5000);
  } finally {
    button.disabled = false;
    button.textContent = 'Обновить конфигурацию';
  }
}

function renderUpdate(update) {
  const banner = $('#update-banner');
  const text = $('#update-text');
  const btn = $('#update-btn');
  const stateLine = $('#app-update-state');
  const channel = (state.status && state.status.updateChannel) || (update && update.channel) || 'release';
  const channelName = channel === 'dev' ? 'Dev' : 'Release';
  if (!update || update.status === 'none' || update.status === 'disabled') {
    show(banner, false);
    stateLine.textContent = update && update.status === 'disabled'
      ? `Автообновление доступно в установленной версии. Ветка: ${channelName}.`
      : `Обновлений не найдено. Ветка: ${channelName}.`;
    btn.textContent = 'Установить';
    btn.disabled = false;
    return;
  }
  if (update.status === 'checking') {
    stateLine.textContent = `Проверка обновлений (${channelName})…`;
    show(banner, false);
    return;
  }
  if (update.status === 'available' || update.status === 'progress') {
    const pct = Number(update.percent || 0);
    const msg = `Доступна версия ${update.latest || ''} (${channelName}). Загрузка: ${pct}%`;
    stateLine.textContent = msg;
    text.textContent = msg;
    btn.textContent = `${pct}%`;
    btn.disabled = true;
    show(banner, true);
    return;
  }
  if (update.status === 'ready') {
    const msg = `Версия ${update.latest || ''} (${channelName}) загружена и готова к установке.`;
    stateLine.textContent = msg;
    text.textContent = msg;
    btn.textContent = 'Перезапустить и установить';
    btn.disabled = false;
    show(banner, true);
    return;
  }
  if (update.status === 'error') {
    stateLine.textContent = `Ошибка обновления (${channelName}): ${update.error || 'неизвестная ошибка'}`;
    show(banner, false);
  }
}

async function checkAppUpdate() {
  try {
    const res = await window.hw.updater.check();
    if (res && res.status === 'none') toast('Установлена актуальная версия.');
    else if (res && res.status === 'disabled') toast('Проверка обновлений доступна в установленной версии приложения.', 'error');
  } catch (err) {
    toast(err.message || 'Не удалось проверить обновления.', 'error');
  }
}

async function installUpdate() {
  try {
    await window.hw.updater.install();
  } catch (err) {
    toast(err.message || 'Не удалось установить обновление.', 'error');
  }
}

function renderSettings() {
  const status = state.status || {};
  $('#auto-connect').checked = Boolean(status.autoConnect);
  $('#auto-start').checked = Boolean(status.autostart);
  const channel = status.updateChannel || 'release';
  const sel = $('#update-channel');
  if (sel) sel.value = channel;
  const hint = $('#update-channel-hint');
  if (hint) hint.textContent = CHANNEL_HINTS[channel] || CHANNEL_HINTS.release;
}

async function togglePref(key, value) {
  try {
    if (key === 'autoConnect') await window.hw.settings.prefs({ autoConnect: value });
    if (key === 'autoStart') await window.hw.settings.autostart(value);
  } catch (err) {
    toast(err.message || 'Не удалось сохранить настройку.', 'error');
    renderSettings();
  }
}

async function changeUpdateChannel(channel) {
  const next = channel === 'dev' ? 'dev' : 'release';
  try {
    await window.hw.updater.setChannel(next);
    if (state.status) state.status.updateChannel = next;
    renderSettings();
    toast(next === 'dev' ? 'Включена ветка Dev. Проверяем обновления…' : 'Включена ветка Release. Проверяем обновления…');
  } catch (err) {
    toast(err.message || 'Не удалось изменить ветку обновлений.', 'error');
    renderSettings();
  }
}

function renderHealth(data) {
  const list = $('#health-list');
  list.innerHTML = '';
  const rows = (data && data.servers) || [];
  show($('#health-empty'), rows.length === 0);
  rows.forEach((row) => {
    const li = document.createElement('li');
    li.className = 'health-item';
    const name = document.createElement('b');
    name.textContent = row.name || 'Сервер';
    const tags = document.createElement('div');
    tags.className = 'health-tags';
    const online = document.createElement('span');
    online.className = `htag ${row.ok ? 'ok' : 'bad'}`;
    online.textContent = row.ok ? `Доступен${row.ms ? ' · ' + row.ms + ' мс' : ''}` : 'Недоступен';
    tags.append(online);
    li.append(name, tags);
    list.appendChild(li);
  });
  $('#health-meta').textContent = data && data.checked_at ? `Проверено: ${data.checked_at} (UTC)` : '';
}

async function runHealth() {
  clearTimeout(healthTimer);
  const btn = $('#health-btn');
  btn.disabled = true;
  btn.textContent = 'Проверка…';
  try {
    const data = await window.hw.diag.health();
    state.health = data;
    renderHealth(data);
  } catch (err) {
    toast(err.message || 'Не удалось проверить серверы.', 'error', 5000);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Проверить';
  }
}

function delayClass(ms) {
  if (!ms) return 'bad';
  if (ms < 150) return 'good';
  if (ms < 400) return 'mid';
  return 'slow';
}

function renderDelays(listId, emptyId, rows) {
  const list = $(listId);
  list.innerHTML = '';
  show($(emptyId), rows.length === 0);
  const max = Math.max(400, ...rows.map((row) => row.delay || 0));
  rows.forEach((row) => {
    const li = document.createElement('li');
    li.className = 'delay-item';
    const name = document.createElement('span');
    name.className = 'delay-name';
    name.textContent = row.name;
    const bar = document.createElement('span');
    bar.className = 'delay-bar';
    const fill = document.createElement('i');
    fill.className = delayClass(row.delay);
    fill.style.width = row.delay ? `${Math.min(100, (row.delay / max) * 100)}%` : '0%';
    bar.appendChild(fill);
    const value = document.createElement('b');
    value.className = delayClass(row.delay);
    value.textContent = row.delay ? `${row.delay} мс` : '—';
    li.append(name, bar, value);
    list.appendChild(li);
  });
}

async function runServerDelays() {
  const btn = $('#diag-servers-btn');
  btn.disabled = true;
  btn.textContent = 'Проверка…';
  try {
    const rows = await window.hw.diag.delayGroup('Proxy');
    const servers = rows.filter((row) => row.name !== 'DIRECT' && row.name !== 'Auto' && row.name !== 'Proxy');
    renderDelays('#delay-servers', '#delay-servers-empty', servers.sort((a, b) => (a.delay || 1e9) - (b.delay || 1e9)));
  } catch (err) {
    toast(err.message || 'Не удалось проверить серверы.', 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Проверить';
  }
}

async function runServiceDelays() {
  const btn = $('#diag-services-btn');
  btn.disabled = true;
  btn.textContent = 'Проверка…';
  try {
    const rows = await window.hw.diag.delayServices();
    renderDelays('#delay-services', '#delay-services-empty', rows);
  } catch (err) {
    toast(err.message || 'Не удалось проверить сервисы.', 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Проверить';
  }
}

const LOG_LIMIT = 1000;
let logLines = [];
let logPending = [];
let logsActive = false;
let healthTimer = null;

function logRow(entry) {
  const row = document.createElement('div');
  const type = String(entry.type || 'info').toLowerCase();
  row.className = `log-row lvl-${type}`;
  const time = document.createElement('span');
  time.className = 'log-time';
  time.textContent = new Date(entry.time || Date.now()).toLocaleTimeString('ru-RU', { hour12: false });
  const level = document.createElement('span');
  level.className = 'log-level';
  level.textContent = type.toUpperCase();
  const text = document.createElement('span');
  text.className = 'log-text';
  text.textContent = entry.payload || '';
  row.append(time, level, text);
  return row;
}

function renderLogs() {
  const view = $('#logs-view');
  view.innerHTML = '';
  logLines.forEach((entry) => view.appendChild(logRow(entry)));
  $('#logs-count').textContent = `${logLines.length} строк`;
  show($('#logs-empty'), logLines.length === 0);
  if ($('#logs-scroll').checked) view.scrollTop = view.scrollHeight;
}

function pushLog(entry) {
  if ($('#logs-pause').checked) { logPending.push(entry); return; }
  logLines.push(entry);
  if (logLines.length > LOG_LIMIT) logLines = logLines.slice(-LOG_LIMIT);
  const view = $('#logs-view');
  const atBottom = view.scrollHeight - view.scrollTop - view.clientHeight < 40;
  view.appendChild(logRow(entry));
  while (view.childElementCount > LOG_LIMIT) view.removeChild(view.firstChild);
  $('#logs-count').textContent = `${logLines.length} строк`;
  show($('#logs-empty'), false);
  if ($('#logs-scroll').checked && atBottom) view.scrollTop = view.scrollHeight;
}

async function startLogs() {
  logsActive = true;
  try {
    const res = await window.hw.logs.start($('#logs-level').value);
    if (!res.running) {
      logLines = (res.tail || '').split('\n').filter(Boolean).map((line) => ({ type: 'app', payload: line, time: Date.now() }));
      renderLogs();
      $('#logs-empty').textContent = 'Подключитесь, чтобы увидеть журнал ядра. Ниже показаны записи приложения.';
      show($('#logs-empty'), logLines.length === 0);
    } else {
      $('#logs-empty').textContent = 'Записей пока нет.';
      renderLogs();
    }
  } catch (err) {
    toast(err.message || 'Не удалось запустить чтение журнала.', 'error');
  }
}

async function stopLogs() {
  logsActive = false;
  try { await window.hw.logs.stop(); } catch (err) { /* already stopped */ }
}

function flushPendingLogs() {
  if ($('#logs-pause').checked) return;
  const queued = logPending;
  logPending = [];
  queued.forEach(pushLog);
}

function switchPage(page) {
  const previous = state.page;
  state.page = page;
  if (previous === 'logs' && page !== 'logs') stopLogs();
  if (page === 'logs' && previous !== 'logs') startLogs();
  if (previous === 'diag' && page !== 'diag') clearTimeout(healthTimer);
  if (page === 'diag' && previous !== 'diag' && !state.health) runHealth();
  $$('.nav-item').forEach((item) => item.classList.toggle('active', item.dataset.page === page));
  $$('.page').forEach((item) => item.classList.toggle('active', item.dataset.page === page));
  const content = $('.content');
  if (content) content.scrollTop = 0;
}

function bind() {
  $('#login-form').addEventListener('submit', submitLogin);
  $('#login-site').addEventListener('click', () => window.hw.app.openSite());
  $('#logout-btn').addEventListener('click', logout);
  $$('.nav-item').forEach((item) => item.addEventListener('click', () => switchPage(item.dataset.page)));
  $$('[data-window]').forEach((button) => button.addEventListener('click', () => window.hw.app.window(button.dataset.window)));
  $('#connect-btn').addEventListener('click', toggleConnection);
  $$('#mode-toggle button').forEach((button) => button.addEventListener('click', () => switchMode(button.dataset.mode)));
  $('#refresh-btn').addEventListener('click', refreshConfig);
  $('#update-btn').addEventListener('click', installUpdate);
  $('#settings-app-update').addEventListener('click', checkAppUpdate);
  $('#health-btn').addEventListener('click', runHealth);
  $('#diag-servers-btn').addEventListener('click', runServerDelays);
  $('#diag-services-btn').addEventListener('click', runServiceDelays);
  $('#logs-level').addEventListener('change', () => { if (logsActive) startLogs(); });
  $('#logs-pause').addEventListener('change', flushPendingLogs);
  $('#logs-clear').addEventListener('click', () => { logLines = []; logPending = []; renderLogs(); });
  $('#logs-copy').addEventListener('click', async () => {
    const text = logLines.map((entry) => `${entry.payload}`).join('\n');
    try { await navigator.clipboard.writeText(text); toast('Журнал скопирован.'); }
    catch (err) { toast('Не удалось скопировать журнал.', 'error'); }
  });
  window.hw.events.onLogLine((entry) => { if (logsActive) pushLog(entry); });
  window.hw.events.onLog((line) => { if (logsActive) pushLog({ type: 'app', payload: line, time: Date.now() }); });
  $('#error-close').addEventListener('click', () => { show($('#error-banner'), false); if (state.status) state.status.error = null; });
  $('#node-select').addEventListener('change', async (event) => {
    const name = event.target.value;
    if (!state.status || !state.status.connected) { toast('Сначала подключитесь к VPN.', 'error'); return; }
    try { await window.hw.vpn.selectNode(name); toast('Сервер переключён.'); }
    catch (err) { toast(err.message || 'Не удалось переключить сервер.', 'error'); }
  });
  $$('#route-modes .route-mode').forEach((button) => button.addEventListener('click', () => savePatch({ mode: button.dataset.route })));
  $('#direct-ru').addEventListener('change', (event) => savePatch({ direct_ru: event.target.checked }));
  $('#app-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const name = normalizeAppName($('#app-input').value);
    if (!name) return;
    const apps = state.settings.apps || [];
    if (apps.includes(name)) { toast('Это приложение уже есть в списке.'); return; }
    $('#app-input').value = '';
    savePatch({ apps: [...apps, name] });
  });
  $('#site-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const raw = $('#site-input').value.trim();
    if (!raw) return;
    const clean = raw.replace(/^https?:\/\//i, '').split('/')[0].split('?')[0].split('#')[0].trim().toLowerCase();
    if (!clean) return;
    if (isIp(clean)) {
      const ips = state.settings.ips || [];
      if (ips.includes(clean)) { toast('Этот адрес уже есть в списке.'); return; }
      savePatch({ ips: [...ips, clean] });
    } else {
      const domains = state.settings.domains || [];
      if (domains.includes(clean)) { toast('Этот домен уже есть в списке.'); return; }
      savePatch({ domains: [...domains, clean] });
    }
    $('#site-input').value = '';
  });
  $('#pick-processes').addEventListener('click', openProcesses);
  $('#processes-close').addEventListener('click', () => show($('#processes-modal'), false));
  $('#processes-cancel').addEventListener('click', () => show($('#processes-modal'), false));
  $('#processes-refresh').addEventListener('click', loadProcesses);
  $('#processes-save').addEventListener('click', saveProcesses);
  $('#process-search').addEventListener('input', renderProcesses);
  $('#processes-modal').addEventListener('click', (event) => { if (event.target === $('#processes-modal')) show($('#processes-modal'), false); });
  $('#auto-connect').addEventListener('change', (event) => togglePref('autoConnect', event.target.checked));
  $('#auto-start').addEventListener('change', (event) => togglePref('autoStart', event.target.checked));
  $('#update-channel').addEventListener('change', (event) => changeUpdateChannel(event.target.value));
  $('#settings-update').addEventListener('click', refreshConfig);
  $('#settings-folder').addEventListener('click', () => window.hw.app.openFolder());
  $('#settings-site').addEventListener('click', () => window.hw.app.openSite());
  $('#settings-donate').addEventListener('click', () => window.hw.app.openDonate());
  $('#donate-banner-btn').addEventListener('click', () => window.hw.app.openDonate());
  $('#donate-close').addEventListener('click', () => {
    const c = document.querySelector('.donate-card');
    if (c) c.classList.add('hidden');
    localStorage.setItem('hw.hideDonate', '1');
  });
  $('#settings-log').addEventListener('click', async () => {
    const log = await window.hw.app.log();
    const panel = $('#core-log');
    panel.textContent = log || 'Журнал пуст.';
    show(panel, true);
  });
}

async function boot() {
  bind();
  if (localStorage.getItem('hw.hideDonate') === '1') {
    const c = document.querySelector('.donate-card');
    if (c) c.classList.add('hidden');
  }
  try {
    const fresh = await window.hw.auth.state();
    applyStatus(fresh.status);
    if (fresh.user) showApp(); else showLogin();
  } catch (err) {
    showLogin();
  }
  window.hw.events.onStatus((status) => {
    applyStatus(status);
    if (!status.user) showLogin(); else if ($('#app-view').classList.contains('hidden')) showApp();
  });
}

document.addEventListener('DOMContentLoaded', boot);
