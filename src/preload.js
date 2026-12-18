'use strict';

const { contextBridge, ipcRenderer } = require('electron');

async function call(channel, ...args) {
  const res = await ipcRenderer.invoke(channel, ...args);
  if (!res || typeof res !== 'object') {
    throw new Error('Нет ответа от приложения');
  }
  if (!res.ok) {
    const error = new Error(res.error || 'Неизвестная ошибка');
    error.status = res.status || 0;
    throw error;
  }
  return res.data;
}

contextBridge.exposeInMainWorld('hw', {
  auth: {
    login: (login, password) => call('auth:login', login, password),
    logout: () => call('auth:logout'),
    state: () => call('auth:state'),
  },
  vpn: {
    status: () => call('vpn:status'),
    connect: (mode) => call('vpn:connect', mode),
    disconnect: () => call('vpn:disconnect'),
    refresh: () => call('vpn:refresh'),
    apply: () => call('vpn:apply'),
    servers: () => call('vpn:servers'),
    selectNode: (name) => call('vpn:select-node', name),
  },
  settings: {
    save: (patch) => call('settings:save', patch),
    prefs: (patch) => call('settings:prefs', patch),
    autostart: (enabled) => call('settings:autostart', enabled),
  },
  processes: () => call('processes:list'),
  updater: {
    check: () => call('updater:check'),
    install: () => call('updater:install'),
    setChannel: (channel) => call('updater:channel', channel),
  },
  diag: {
    delayGroup: (group, url) => call('diag:delay-group', group, url),
    delayServices: () => call('diag:delay-services'),
    health: () => call('diag:health'),
  },
  logs: {
    start: (level) => call('logs:start', level),
    stop: () => call('logs:stop'),
  },
  app: {
    openSite: () => call('app:open-site'),
    openDonate: () => call('app:open-donate'),
    openFolder: () => call('app:open-folder'),
    openDownload: () => call('app:open-download'),
    log: () => call('app:log'),
    quit: () => call('app:quit'),
    window: (action) => call('window:action', action),
  },
  events: {
    onStatus: (callback) => {
      const listener = (_event, status) => callback(status);
      ipcRenderer.on('vpn:status', listener);
      return () => ipcRenderer.removeListener('vpn:status', listener);
    },
    onLogLine: (callback) => {
      const listener = (_event, entry) => callback(entry);
      ipcRenderer.on('logs:line', listener);
      return () => ipcRenderer.removeListener('logs:line', listener);
    },
    onLog: (callback) => {
      const listener = (_event, line) => callback(line);
      ipcRenderer.on('vpn:log', listener);
      return () => ipcRenderer.removeListener('vpn:log', listener);
    },
  },
});
