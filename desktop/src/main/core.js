'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');

const { CONTROLLER, MIHOMO, GEOIP_URL, GEOSITE_URL } = require('./config');
const service = require('./service');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function run(cmd, args, options = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, timeout: 120000, ...options }, (err, stdout, stderr) => {
      resolve({ code: err ? (err.code || 1) : 0, stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

const TUN_DEVICE = 'HatsuneTun';

/**
 * Гарантирует своё имя TUN-адаптера даже в старом конфиге с сервера.
 * Без этого mihomo пытается занять адаптер "Mihomo", который использует Clash Verge.
 */
function withTunDevice(text) {
  const lines = String(text).split(/\r?\n/);
  const start = lines.findIndex((line) => /^tun:\s*(#.*)?$/.test(line));
  if (start === -1) return text;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i].trim() && !/^\s/.test(lines[i])) {
      end = i;
      break;
    }
  }
  for (let i = start + 1; i < end; i += 1) {
    if (/^\s+device:\s*/.test(lines[i])) {
      const indent = (lines[i].match(/^\s*/) || ['  '])[0];
      lines[i] = `${indent}device: ${TUN_DEVICE}`;
      return lines.join('\n');
    }
  }
  lines.splice(start + 1, 0, `  device: ${TUN_DEVICE}`);
  return lines.join('\n');
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

async function downloadToFile(url, dest, onProgress) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10 * 60 * 1000);
  try {
    let res;
    try {
      const electron = require('electron');
      if (electron && electron.net && electron.net.fetch) {
        res = await electron.net.fetch(url, { signal: controller.signal, redirect: 'follow' });
      }
    } catch (err) {
      res = null;
    }
    if (!res) {
      res = await fetch(url, { signal: controller.signal, redirect: 'follow' });
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const total = Number(res.headers.get('content-length') || 0);
    const chunks = [];
    let received = 0;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(value));
      received += value.length;
      if (onProgress) onProgress(received, total);
    }
    fs.writeFileSync(dest, Buffer.concat(chunks));
  } finally {
    clearTimeout(timer);
  }
}

class Core {
  constructor({ dir, store, api, onLog }) {
    this.dir = dir;
    this.store = store;
    this.api = api;
    this.onLog = onLog || (() => {});
    this.workDir = path.join(dir, 'core');
    this.binPath = path.join(this.workDir, 'mihomo.exe');
    this.configPath = path.join(this.workDir, 'config.yaml');
    this.logPath = path.join(this.workDir, 'core.log');
    this.process = null;
    this.viaService = false;
    this.serviceUp = false;
    this.etag = null;
    this.configMeta = null;
    this.tunActive = false;
    this.starting = false;
    fs.mkdirSync(this.workDir, { recursive: true });
  }

  log(message) {
    const line = `[${new Date().toISOString()}] ${message}`;
    this.onLog(line);
    try {
      fs.appendFileSync(this.logPath, line + '\n', 'utf8');
      const stat = fs.statSync(this.logPath);
      if (stat.size > 2 * 1024 * 1024) fs.truncateSync(this.logPath, 0);
    } catch (err) {
      // лог не критичен
    }
  }

  get secret() {
    let secret = this.store.get('coreSecret');
    if (!secret) {
      secret = crypto.randomBytes(24).toString('hex');
      this.store.set('coreSecret', secret);
    }
    return secret;
  }

  get running() {
    if (this.viaService) return this.serviceUp;
    return Boolean(this.process && this.process.exitCode === null && !this.process.killed);
  }

  async ensureCore(onProgress) {
    if (fs.existsSync(this.binPath) && fs.statSync(this.binPath).size > 1024 * 1024) {
      return this.binPath;
    }
    this.log('Скачиваю ядро mihomo ' + MIHOMO.version);
    const zipPath = path.join(this.workDir, 'mihomo.zip');
    const urls = [MIHOMO.mirror, MIHOMO.url];
    let lastError = null;
    for (const url of urls) {
      try {
        await downloadToFile(url, zipPath, onProgress);
        const digest = await sha256File(zipPath);
        if (MIHOMO.sha256 && digest !== MIHOMO.sha256) {
          throw new Error('Контрольная сумма не совпала');
        }
        lastError = null;
        break;
      } catch (err) {
        lastError = err;
        this.log(`Не удалось скачать ядро с ${url}: ${err.message}`);
        try {
          fs.unlinkSync(zipPath);
        } catch (e) {
          // нет файла
        }
      }
    }
    if (lastError) throw new Error('Не удалось скачать ядро mihomo: ' + lastError.message);

    const extractDir = path.join(this.workDir, 'extract');
    fs.rmSync(extractDir, { recursive: true, force: true });
    fs.mkdirSync(extractDir, { recursive: true });
    const ps = await run('powershell.exe', [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(
        /'/g,
        "''"
      )}' -Force`,
    ]);
    if (ps.code !== 0) throw new Error('Не удалось распаковать ядро: ' + ps.stderr.slice(0, 200));

    const found = fs
      .readdirSync(extractDir)
      .filter((name) => /^mihomo.*\.exe$/i.test(name) && !/alpha/i.test(name))
      .sort((a, b) => a.length - b.length)[0];
    if (!found) throw new Error('В архиве не найден mihomo.exe');
    fs.copyFileSync(path.join(extractDir, found), this.binPath);
    fs.rmSync(zipPath, { force: true });
    fs.rmSync(extractDir, { recursive: true, force: true });
    this.log('Ядро установлено: ' + this.binPath);
    return this.binPath;
  }

  async ensureGeo() {
    const names = ['geoip.dat', 'geosite.dat', 'Country.mmdb', 'ASN.mmdb'];
    const missing = names.filter((name) => !fs.existsSync(path.join(this.workDir, name)));
    if (!missing.length) return;

    const candidates = [
      path.join(process.env.APPDATA || '', 'io.github.clash-verge-rev.clash-verge-rev'),
      path.join(process.env.APPDATA || '', 'clash-verge'),
      path.join(process.env.LOCALAPPDATA || '', 'io.github.clash-verge-rev.clash-verge-rev'),
      path.join(process.env.USERPROFILE || '', '.config', 'clash-verge'),
    ];
    for (const name of [...missing]) {
      for (const dir of candidates) {
        const source = path.join(dir, name);
        try {
          if (fs.existsSync(source) && fs.statSync(source).size > 1024) {
            fs.copyFileSync(source, path.join(this.workDir, name));
            missing.splice(missing.indexOf(name), 1);
            this.log('Гео-данные взяты из Clash Verge: ' + name);
            break;
          }
        } catch (err) {
          // пробуем следующий каталог
        }
      }
    }

    const downloads = {
      'geoip.dat': GEOIP_URL,
      'geosite.dat': GEOSITE_URL,
    };
    for (const name of missing) {
      const url = downloads[name];
      if (!url) continue;
      try {
        this.log('Скачиваю гео-данные: ' + name);
        await downloadToFile(url, path.join(this.workDir, name));
      } catch (err) {
        this.log('Не удалось скачать ' + name + ': ' + err.message);
      }
    }
  }

  writeConfig(text) {
    const prepared = withTunDevice(String(text).replace(/__APP_SECRET__/g, this.secret));
    fs.writeFileSync(this.configPath, prepared, 'utf8');
    return prepared;
  }

  /** Чужой активный TUN (Clash Verge и подобные) — с ним наш TUN конфликтует. */
  async foreignTun() {
    const res = await run(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        `Get-NetAdapter | Where-Object { $_.Status -eq 'Up' -and $_.Name -ne '${TUN_DEVICE}' } | ForEach-Object { $_.Name + '|' + $_.InterfaceDescription }`,
      ],
      { timeout: 20000 },
    );
    if (res.code !== 0) return null;
    for (const line of res.stdout.split(/\r?\n/)) {
      const [name, description] = line.split('|');
      if (!name || !description) continue;
      if (/meta tunnel|wintun|wireguard|openvpn|tap-windows|tap adapter/i.test(description)) {
        return { name: name.trim(), description: description.trim() };
      }
    }
    return null;
  }

  async health(timeout = 1500) {
    try {
      return await this.request('/version', { timeout });
    } catch (err) {
      return null;
    }
  }

  async request(pathname, { method = 'GET', body, timeout = 3000 } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const res = await fetch(`http://${CONTROLLER}${pathname}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.secret}`,
          'Content-Type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return text ? JSON.parse(text) : {};
    } finally {
      clearTimeout(timer);
    }
  }

  async start({ tun = false, onProgress } = {}) {
    if (this.starting) throw new Error('Ядро уже запускается');
    this.starting = true;
    try {
      await this.ensureCore(onProgress);
      await this.ensureGeo();
      await this.stop({ silent: true });

      if (!fs.existsSync(this.configPath)) throw new Error('Конфиг ещё не загружен');
      this.log(`Запускаю ядро (${tun ? 'TUN, через службу' : 'Proxy'})`);

      if (tun) {
        const reply = await service.request(`start\t${this.workDir}\t${this.configPath}`, 60000);
        if (!reply.startsWith('OK')) throw new Error('Служба не запустила ядро: ' + reply);
        this.viaService = true;
        this.serviceUp = true;
        this.tunActive = true;
        return this.waitReady();
      }

      this.viaService = false;
      const out = fs.openSync(this.logPath, 'a');
      this.process = spawn(this.binPath, ['-d', this.workDir, '-f', this.configPath], {
        cwd: this.workDir,
        windowsHide: true,
        stdio: ['ignore', out, out],
      });
      fs.closeSync(out);
      this.tunActive = Boolean(tun);
      this.process.on('exit', (code) => {
        this.log(`Ядро остановилось (код ${code})`);
      });

      return await this.waitReady();
    } finally {
      this.starting = false;
    }
  }

  async waitReady() {
    for (let i = 0; i < 40; i += 1) {
      await sleep(350);
      if (!this.running) break;
      const version = await this.health(1000);
      if (version) {
        this.log('Ядро готово: ' + (version.version || 'mihomo'));
        return { ok: true, version: version.version || MIHOMO.version };
      }
    }

    const tail = this.logTail(12);
    await this.stop({ silent: true });
    throw new Error('Ядро не запустилось. ' + (tail || 'проверь лог'));
  }

  async stop({ silent = false } = {}) {
    if (this.viaService) {
      this.viaService = false;
      this.serviceUp = false;
      this.tunActive = false;
      try {
        await service.request('stop', 10000);
      } catch (err) {
        if (!silent) this.log('Не удалось остановить ядро через службу: ' + err.message);
      }
      await sleep(250);
      return;
    }
    const proc = this.process;
    this.process = null;
    if (!proc) return;
    try {
      if (proc.exitCode === null) {
        await run('taskkill.exe', ['/PID', String(proc.pid), '/T', '/F'], { timeout: 15000 });
      }
    } catch (err) {
      if (!silent) this.log('Не удалось остановить ядро: ' + err.message);
    }
    await sleep(250);
  }

  async reload() {
    if (!this.running) return false;
    try {
      await this.request('/configs?force=true', {
        method: 'PUT',
        body: { path: this.configPath },
        timeout: 8000,
      });
      this.log('Конфиг перезагружен без перезапуска');
      return true;
    } catch (err) {
      this.log('Горячая перезагрузка не удалась: ' + err.message);
      return false;
    }
  }

  logTail(lines = 15) {
    try {
      const text = fs.readFileSync(this.logPath, 'utf8').trim().split('\n');
      return text.slice(-lines).join('\n');
    } catch (err) {
      return '';
    }
  }

  async snapshot() {
    if (!this.running) return null;
    try {
      const [proxies, connections] = await Promise.all([
        this.request('/proxies', { timeout: 2000 }),
        this.request('/connections', { timeout: 2000 }),
      ]);
      const groups = proxies.proxies || {};
      const group = groups.Proxy || groups.GLOBAL || null;
      return {
        node: group && group.now ? group.now : null,
        nodes: group && Array.isArray(group.all) ? group.all.length : 0,
        down: Number(connections.downloadTotal || 0),
        up: Number(connections.uploadTotal || 0),
        connections: (connections.connections || []).length,
      };
    } catch (err) {
      return null;
    }
  }

  async groupDelay(group, url, timeout = 5000) {
    const query = `url=${encodeURIComponent(url)}&timeout=${timeout}`;
    return this.request(`/group/${encodeURIComponent(group)}/delay?${query}`, {
      timeout: timeout + 5000,
    });
  }

  async delay(name, url, timeout = 5000) {
    const query = `url=${encodeURIComponent(url)}&timeout=${timeout}`;
    const res = await this.request(`/proxies/${encodeURIComponent(name)}/delay?${query}`, {
      timeout: timeout + 5000,
    });
    return Number(res.delay || 0);
  }

  /** Потоковые логи mihomo: вызывает onLine для каждой строки. Возвращает функцию остановки. */
  streamLogs(level, onLine) {
    const controller = new AbortController();
    const run = async () => {
      try {
        const res = await fetch(`http://${CONTROLLER}/logs?level=${encodeURIComponent(level)}`, {
          headers: { Authorization: `Bearer ${this.secret}` },
          signal: controller.signal,
        });
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let idx = buffer.indexOf('\n');
          while (idx >= 0) {
            const line = buffer.slice(0, idx).trim();
            buffer = buffer.slice(idx + 1);
            if (line) {
              try {
                const entry = JSON.parse(line);
                onLine({ type: entry.type || 'info', payload: entry.payload || '', time: Date.now() });
              } catch (err) {
                onLine({ type: 'info', payload: line, time: Date.now() });
              }
            }
            idx = buffer.indexOf('\n');
          }
        }
      } catch (err) {
        if (!controller.signal.aborted) onLine({ type: 'error', payload: 'Поток логов прерван: ' + err.message, time: Date.now() });
      }
    };
    run();
    return () => controller.abort();
  }
}

module.exports = { Core, sleep };
