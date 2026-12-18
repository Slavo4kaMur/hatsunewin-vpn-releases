'use strict';

const path = require('path');
const { execFile } = require('child_process');
const { PROXY_PORT } = require('./config');

const SCRIPT = path
  .join(__dirname, '..', '..', 'assets', 'win', 'proxy.ps1')
  .replace('app.asar', 'app.asar.unpacked');

function powershell(args, timeout = 20000) {
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, ...args],
      { windowsHide: true, timeout },
      (err, stdout, stderr) => {
        resolve({ code: err ? (err.code || 1) : 0, out: (stdout || '').trim(), err: (stderr || '').trim() });
      }
    );
  });
}

class SysProxy {
  constructor(store) {
    this.store = store;
    this.enabled = false;
  }

  async snapshot() {
    const res = await powershell(['-Action', 'snapshot']);
    if (res.code !== 0 || !res.out) return null;
    try {
      return JSON.parse(res.out.split('\n').pop());
    } catch (err) {
      return null;
    }
  }

  async enable() {
    if (this.enabled) return { ok: true };
    const prev = await this.snapshot();
    this.store.set('prevProxy', prev);
    const res = await powershell([
      '-Action',
      'enable',
      '-Proxy',
      `127.0.0.1:${PROXY_PORT}`,
    ]);
    if (res.code !== 0) {
      return { ok: false, error: res.err.slice(0, 200) || 'Не удалось включить системный прокси' };
    }
    this.enabled = true;
    return { ok: true, prev };
  }

  async disable() {
    if (!this.enabled) return { ok: true };
    const prev = this.store.get('prevProxy');
    const args = ['-Action', 'disable'];
    if (prev) args.push('-PrevJson', JSON.stringify(prev));
    const res = await powershell(args);
    if (res.code === 0) {
      this.enabled = false;
      this.store.set('prevProxy', null);
      return { ok: true };
    }
    return { ok: false, error: res.err.slice(0, 200) || 'Не удалось вернуть системный прокси' };
  }

  async restoreOnStartup() {
    // Если приложение упало с включённым прокси, возвращаем настройки при запуске.
    this.enabled = true;
    const prev = this.store.get('prevProxy');
    if (prev) {
      await this.disable();
    } else {
      this.enabled = false;
    }
  }
}

module.exports = { SysProxy };
