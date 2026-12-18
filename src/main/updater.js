'use strict';

const { app } = require('electron');
const { UPDATE_FEED, UPDATE_FEEDS } = require('./config');

const MAX_RETRIES = 4;
const RETRY_DELAY_MS = 15000;

/**
 * Автообновление через electron-updater: проверяет latest.yml/dev.yml на feed-URL.
 * Повторяет проверку при ошибках (MAX_RETRIES). Работает только в установленной версии.
 * onChange получает: { status: 'checking'|'available'|'none'|'progress'|'ready'|'error'|'disabled', latest, percent, error }
 */
class Updater {
  constructor(onChange, channel) {
    this.onChange = onChange || (() => {});
    this.enabled = app.isPackaged;
    this.autoUpdater = null;
    this.latest = null;
    this.ready = false;
    this.checking = false;
    this.lastCheck = 0;
    this.retries = 0;

    if (!this.enabled) {
      this.emit({ status: 'disabled' });
      return;
    }

    const { autoUpdater } = require('electron-updater');
    this.autoUpdater = autoUpdater;
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = false;
    autoUpdater.logger = null;

    autoUpdater.on('checking-for-update', () => this.emit({ status: 'checking' }));
    autoUpdater.on('update-available', (info) => {
      this.latest = info.version;
      this.retries = 0;
      this.emit({ status: 'available', latest: info.version, percent: 0 });
    });
    autoUpdater.on('update-not-available', () => {
      this.latest = null;
      this.emit({ status: 'none' });
    });
    autoUpdater.on('download-progress', (progress) => {
      this.emit({ status: 'progress', latest: this.latest, percent: Math.round(progress.percent || 0) });
    });
    autoUpdater.on('update-downloaded', (info) => {
      this.latest = info.version;
      this.ready = true;
      this.emit({ status: 'ready', latest: info.version });
    });
    autoUpdater.on('error', (err) => {
      this.checking = false;
      if (this.latest && !this.ready && this.retries < MAX_RETRIES) {
        this.retries += 1;
        this.emit({ status: 'available', latest: this.latest, percent: 0 });
        setTimeout(() => {
          autoUpdater.downloadUpdate().catch(() => null);
        }, RETRY_DELAY_MS * this.retries);
        return;
      }
      this.emit({ status: 'error', error: friendly(err) });
    });

    // Применяем сохранённую ветку до первой проверки обновлений.
    this.setChannel(channel);
  }

  emit(payload) {
    this.onChange(payload);
  }

  async check() {
    if (!this.enabled) {
      this.emit({ status: 'disabled' });
      return { status: 'disabled' };
    }
    if (this.checking) return { status: 'checking' };
    this.checking = true;
    this.lastCheck = Date.now();
    try {
      await this.autoUpdater.checkForUpdates();
    } catch (err) {
      this.emit({ status: 'error', error: friendly(err) });
    } finally {
      this.checking = false;
    }
    const status = this.ready ? 'ready' : this.latest ? 'available' : 'none';
    return { status, latest: this.latest };
  }

  setChannel(channel) {
    this.channel = normalizeChannel(channel);
    if (!this.autoUpdater) return this.channel;
    this.ready = false;
    this.latest = null;
    this.retries = 0;
    this.autoUpdater.allowDowngrade = this.channel === 'dev';
    this.autoUpdater.allowPrerelease = this.channel === 'dev';
    this.autoUpdater.channel = this.channel === 'dev' ? 'dev' : 'latest';
    this.autoUpdater.setFeedURL({ provider: 'generic', url: feedFor(this.channel), channel: this.autoUpdater.channel });
    return this.channel;
  }

  install() {
    if (!this.enabled || !this.ready) throw new Error('Обновление ещё не загружено.');
    this.autoUpdater.quitAndInstall(false, true);
  }
}

function normalizeChannel(channel) {
  return channel === 'dev' ? 'dev' : 'release';
}

function feedFor(channel) {
  const ch = normalizeChannel(channel);
  return (UPDATE_FEEDS && UPDATE_FEEDS[ch]) || UPDATE_FEED;
}

function friendly(err) {
  const text = String((err && err.message) || err || '');
  if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|net::|fetch failed|Cannot find|404/i.test(text)) {
    return 'Не удалось проверить обновления. Проверьте интернет и попробуйте снова.';
  }
  return 'Ошибка обновления: ' + text.slice(0, 160);
}

module.exports = { Updater };
