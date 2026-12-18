'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/** Простое состояние приложения в userData/state.json. */
class Store {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'state.json');
    this.data = {
      token: null,
      user: null,
      settings: {
        mode: 'exclude',
        apps: [],
        domains: [],
        ips: [],
        direct_ru: true,
      },
      autoConnect: false,
      lastMode: 'proxy',
      updateChannel: 'release',
      proxyPort: 7898,
      prevProxy: null,
    };
    this.load();
  }

  load() {
    try {
      const raw = fs.readFileSync(this.file, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        this.data = { ...this.data, ...parsed };
        this.data.settings = { ...this.data.settings, ...(parsed.settings || {}) };
      }
    } catch (err) {
      // первый запуск или битый файл — не страшно
    }
    this.data.token = this.decodeToken(this.data.token);
    if (!this.data.token) this.data.user = null;
  }

  save() {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const payload = { ...this.data, token: this.encodeToken(this.data.token) };
      fs.writeFileSync(this.file, JSON.stringify(payload, null, 2), 'utf8');
    } catch (err) {
      console.error('store save failed:', err.message);
    }
  }

  get(key) {
    return this.data[key];
  }

  set(key, value) {
    this.data[key] = value;
    this.save();
  }

  patch(obj) {
    this.data = { ...this.data, ...obj };
    this.save();
  }

  get settings() {
    return this.data.settings;
  }

  set settings(value) {
    this.data.settings = value;
    this.save();
  }

  encodeToken(token) {
    if (!token) return null;
    try {
      const { safeStorage } = require('electron');
      if (safeStorage && safeStorage.isEncryptionAvailable()) {
        return { enc: safeStorage.encryptString(token).toString('base64') };
      }
    } catch (err) {
      // fallback ниже
    }
    return { raw: token };
  }

  decodeToken(value) {
    if (!value) return null;
    if (typeof value === 'string') return value;
    if (value.raw) return value.raw;
    if (value.enc) {
      try {
        const { safeStorage } = require('electron');
        return safeStorage.decryptString(Buffer.from(value.enc, 'base64'));
      } catch (err) {
        return null;
      }
    }
    return null;
  }

  hash(value) {
    return crypto.createHash('sha256').update(String(value)).digest('hex');
  }
}

module.exports = { Store };
