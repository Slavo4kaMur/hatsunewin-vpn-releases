'use strict';

const https = require('https');
const { URL } = require('url');
const { API_BASE, API_BACKUP_BASE, API_IP_BASE, API_PIN, APP_VERSION } = require('./config');

class ApiError extends Error {
  constructor(status, message) {
    super(message || 'Ошибка сети');
    this.name = 'ApiError';
    this.status = status || 0;
  }
}

const GATEWAY_STATUSES = [502, 520, 521, 522, 524];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Прямой запрос к серверу по IP. Сертификат выдан на домен, поэтому имя хоста
 * не проверяем, а сверяем отпечаток с закреплённым API_PIN (защита от подмены).
 */
function pinnedFetch(urlString, { method, headers, body, timeout }) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlString);
    const req = https.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || 443,
        path: url.pathname + url.search,
        method,
        headers,
        rejectUnauthorized: false,
        checkServerIdentity: (host, cert) => {
          if (cert && cert.fingerprint256 === API_PIN) return undefined;
          return new Error('Сертификат сервера не совпадает с закреплённым');
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode,
            ok: res.statusCode >= 200 && res.statusCode < 300,
            getHeader: (name) => res.headers[name.toLowerCase()] || null,
            text,
          });
        });
        res.on('error', reject);
      }
    );
    req.setTimeout(timeout, () => {
      const err = new Error('timeout');
      err.name = 'AbortError';
      req.destroy(err);
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

/** Запрос через домен: Electron net.fetch учитывает системный прокси. */
async function domainFetch(url, { method, headers, body, timeout }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    let res;
    try {
      const electron = require('electron');
      res = await electron.net.fetch(url, { method, headers, body, signal: controller.signal });
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      res = await fetch(url, { method, headers, body, signal: controller.signal });
    }
    const text = await res.text();
    return {
      status: res.status,
      ok: res.ok,
      getHeader: (name) => res.headers.get(name),
      text,
    };
  } finally {
    clearTimeout(timer);
  }
}

class Api {
  constructor(store) {
    this.store = store;
    this.domainBase = API_BASE.replace(/\/+$/, '');
    this.backupBase = API_BACKUP_BASE.replace(/\/+$/, '');
    this.ipBase = API_IP_BASE.replace(/\/+$/, '');
  }

  get token() {
    return this.store.get('token') || null;
  }

  /** Сначала прямой IP, потом основной домен, затем резервный. */
  transports() {
    return [
      { base: this.ipBase, send: pinnedFetch },
      { base: this.domainBase, send: domainFetch },
      { base: this.backupBase, send: domainFetch },
    ];
  }

  async request(path, options = {}) {
    const {
      method = 'GET',
      body,
      headers = {},
      timeout = 30000,
      retries = 0,
      expect = 'json',
    } = options;

    const finalHeaders = {
      'User-Agent': `HatsuneWinVPN-App/${APP_VERSION}`,
      Accept: expect === 'yaml' ? 'text/yaml, */*' : 'application/json',
      ...headers,
    };
    if (this.token) finalHeaders.Authorization = `Bearer ${this.token}`;

    let payload;
    if (body !== undefined) {
      payload = JSON.stringify(body);
      finalHeaders['Content-Type'] = 'application/json';
      finalHeaders['Content-Length'] = Buffer.byteLength(payload);
    }

    let lastError = null;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      for (const transport of this.transports()) {
        let res;
        try {
          res = await transport.send(transport.base + path, {
            method,
            headers: finalHeaders,
            body: payload,
            timeout,
          });
        } catch (err) {
          lastError = new ApiError(0, err.name === 'AbortError' ? 'Сервер не ответил вовремя' : 'Нет связи с сервером');
          continue;
        }

        if (GATEWAY_STATUSES.includes(res.status)) {
          lastError = new ApiError(res.status, 'Сервер временно недоступен. Попробуй ещё раз через минуту.');
          continue;
        }

        if (res.status === 304) {
          return { status: 304, etag: res.getHeader('etag') };
        }

        if (!res.ok) {
          let detail = '';
          try {
            const parsed = JSON.parse(res.text);
            detail = parsed.detail || parsed.message || '';
          } catch (err) {
            detail = res.text.slice(0, 200);
          }
          throw new ApiError(res.status, detail || `HTTP ${res.status}`);
        }

        if (expect === 'yaml') {
          return {
            status: res.status,
            text: res.text,
            etag: res.getHeader('etag'),
            version: res.getHeader('x-config-version'),
            source: res.getHeader('x-config-source'),
            proxies: Number(res.getHeader('x-config-proxies') || 0),
          };
        }
        return res.text ? JSON.parse(res.text) : {};
      }

      if (attempt < retries) await sleep(2000 * (attempt + 1));
    }
    throw lastError || new ApiError(0, 'Нет связи с сервером');
  }

  ping() {
    return this.request('/api/app/ping', { timeout: 10000, retries: 2 });
  }

  checkUpdate() {
    return this.request('/api/app/version', { timeout: 15000, retries: 1 });
  }

  login(login, password) {
    return this.request('/api/app/login', {
      method: 'POST',
      body: { login, password },
      timeout: 30000,
      retries: 4,
    });
  }

  me() {
    return this.request('/api/app/me', { timeout: 20000, retries: 2 });
  }

  config({ tun = false, safe = false, etag = null, route = null } = {}) {
    const query = [];
    if (tun) query.push('tun=1');
    if (safe) query.push('safe=1');
    if (route === 'include' || route === 'exclude') query.push(`route=${route}`);
    const suffix = query.length ? `?${query.join('&')}` : '';
    const headers = etag ? { 'If-None-Match': etag } : {};
    return this.request(`/api/app/config${suffix}`, {
      expect: 'yaml',
      headers,
      timeout: 45000,
      retries: 2,
    });
  }

  servers() {
    return this.request('/api/app/servers', { timeout: 20000, retries: 2 });
  }

  getSettings() {
    return this.request('/api/app/settings', { timeout: 20000, retries: 2 });
  }

  putSettings(settings) {
    return this.request('/api/app/settings', {
      method: 'PUT',
      body: settings,
      timeout: 30000,
      retries: 2,
    });
  }

  refreshSubscription() {
    return this.request('/api/app/refresh', {
      method: 'POST',
      body: {},
      timeout: 45000,
      retries: 2,
    });
  }
}

module.exports = { Api, ApiError, sleep };
