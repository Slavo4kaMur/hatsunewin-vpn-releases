'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { execFile } = require('child_process');

const SERVICE_NAME = 'HatsuneWinVPNService';
const PIPE_PATH = '\\\\.\\pipe\\HatsuneWinVPN';
const INSTALL_DIR = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'HatsuneWin VPN', 'service');
const SERVICE_EXE = path.join(INSTALL_DIR, 'hwvpn-service.exe');
const CORE_EXE = path.join(INSTALL_DIR, 'mihomo.exe');
const CANCEL_PATTERN = /canceled by the user|cancelled by the user|отменена пользователем|отменено пользователем/i;

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function run(cmd, args, timeout = 60000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, timeout }, (err, stdout, stderr) => {
      resolve({ code: err ? err.code || 1 : 0, stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

function logInstall(logDir, line) {
  if (!logDir) return;
  try {
    fs.appendFileSync(path.join(logDir, 'service-install.log'), `[${new Date().toISOString()}] ${line}\n`, 'utf8');
  } catch (err) {
    // лог не критичен
  }
}

/** Отправляет одну команду службе и возвращает строку ответа. */
function request(line, timeout = 8000) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(PIPE_PATH);
    let buffer = '';
    let done = false;
    const finish = (err, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err);
      else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error('Служба не ответила')), timeout);
    socket.on('connect', () => socket.write(line + '\n'));
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const idx = buffer.indexOf('\n');
      if (idx !== -1) finish(null, buffer.slice(0, idx).trim());
    });
    socket.on('error', (err) => finish(err));
    socket.on('end', () => finish(null, buffer.trim()));
  });
}

/** Служба отвечает на pipe. */
async function isRunning() {
  try {
    const reply = await request('ping', 2000);
    return reply === 'OK pong';
  } catch (err) {
    return false;
  }
}

/** Код выхода sc не зависит от языка системы (вывод на русской Windows другой). */
async function isInstalled() {
  const res = await run('sc.exe', ['query', SERVICE_NAME], 10000);
  return res.code === 0;
}

/**
 * Служба готова к TUN: установлена, запущена и её ядро совпадает с нашим.
 * Если ядро обновилось или службы нет — нужна установка.
 */
async function isReady(coreBin, serviceExeBundled) {
  if (!fs.existsSync(SERVICE_EXE) || !fs.existsSync(CORE_EXE)) return false;
  try {
    if (sha256(CORE_EXE) !== sha256(coreBin)) return false;
    if (serviceExeBundled && sha256(SERVICE_EXE) !== sha256(serviceExeBundled)) return false;
  } catch (err) {
    return false;
  }
  if (!(await isInstalled())) return false;
  return isRunning();
}

/** Два скрипта: внутренний (от администратора) и внешний (запускает его через UAC). */
function installScripts({ serviceExeBundled, coreBin, inner, result }) {
  const q = (value) => String(value).replace(/'/g, "''");
  const innerLines = [
    `$ErrorActionPreference = 'Stop'`,
    `try {`,
    `  $dir = '${q(INSTALL_DIR)}'`,
    `  if (Get-Service -Name '${SERVICE_NAME}' -ErrorAction SilentlyContinue) {`,
    `    Stop-Service -Name '${SERVICE_NAME}' -Force -ErrorAction SilentlyContinue`,
    `    sc.exe delete '${SERVICE_NAME}' | Out-Null`,
    `    Start-Sleep -Seconds 2`,
    `  }`,
    `  New-Item -ItemType Directory -Force -Path $dir | Out-Null`,
    `  Copy-Item -LiteralPath '${q(serviceExeBundled)}' -Destination (Join-Path $dir 'hwvpn-service.exe') -Force`,
    `  Copy-Item -LiteralPath '${q(coreBin)}' -Destination (Join-Path $dir 'mihomo.exe') -Force`,
    `  New-Service -Name '${SERVICE_NAME}' -BinaryPathName ('"' + (Join-Path $dir 'hwvpn-service.exe') + '"') -DisplayName 'HatsuneWin VPN Service' -Description 'Запускает TUN-режим HatsuneWin VPN без запроса прав администратора.' -StartupType Automatic | Out-Null`,
    `  Start-Service -Name '${SERVICE_NAME}'`,
    `  Set-Content -LiteralPath '${q(result)}' -Value 'OK' -Encoding UTF8`,
    `} catch {`,
    `  Set-Content -LiteralPath '${q(result)}' -Value ('ERR ' + $_.Exception.Message) -Encoding UTF8`,
    `  exit 1`,
    `}`,
  ];
  const outerLines = [
    `$ErrorActionPreference = 'Stop'`,
    `try {`,
    `  $p = Start-Process -FilePath powershell.exe -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File','"${q(inner)}"') -Verb RunAs -Wait -PassThru`,
    `  if (-not (Test-Path -LiteralPath '${q(result)}')) { Set-Content -LiteralPath '${q(result)}' -Value ('ERR код выхода ' + $p.ExitCode) -Encoding UTF8 }`,
    `} catch {`,
    `  Set-Content -LiteralPath '${q(result)}' -Value ('ELEVATE ' + $_.Exception.Message) -Encoding UTF8`,
    `}`,
  ];
  // BOM нужен, чтобы PowerShell 5 правильно прочитал русский текст в скриптах
  const withBom = (lines) => '\uFEFF' + lines.join('\r\n');
  return { inner: withBom(innerLines), outer: withBom(outerLines) };
}

/**
 * Одноразовая установка службы. Один запрос UAC: внешний скрипт запускает
 * внутренний с правами администратора, он копирует файлы и регистрирует службу.
 */
async function install({ serviceExeBundled, coreBin, logDir }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hwvpn-install-'));
  const innerFile = path.join(tmp, 'install.ps1');
  const outerFile = path.join(tmp, 'elevate.ps1');
  const resultFile = path.join(tmp, 'result.txt');
  const scripts = installScripts({ serviceExeBundled, coreBin, inner: innerFile, result: resultFile });
  fs.writeFileSync(innerFile, scripts.inner, 'utf8');
  fs.writeFileSync(outerFile, scripts.outer, 'utf8');

  const res = await run(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', outerFile],
    300000
  );
  let outcome = '';
  try {
    outcome = fs.readFileSync(resultFile, 'utf8').trim();
  } catch (err) {
    outcome = '';
  }
  const details = `выход=${res.code}; вывод=${res.stdout.trim()}; ошибки=${res.stderr.trim()}`;
  logInstall(logDir, `результат="${outcome}"; ${details}`);
  fs.rmSync(tmp, { recursive: true, force: true });

  if (outcome !== 'OK') {
    if (CANCEL_PATTERN.test(outcome) || CANCEL_PATTERN.test(res.stdout + res.stderr)) {
      return { ok: false, cancelled: true, error: 'Установка службы отменена: подтверди запрос администратора' };
    }
    const reason = outcome.replace(/^(ERR|ELEVATE)\s*/, '');
    const tail = (res.stdout + ' ' + res.stderr).replace(/\s+/g, ' ').trim().slice(0, 300);
    const extra = reason ? reason : `скрипт не записал результат (${tail || 'нет вывода'})`;
    return { ok: false, error: `Не удалось установить службу: ${extra}` };
  }

  let last = '';
  for (let i = 0; i < 20; i += 1) {
    try {
      last = await request('ping', 2000);
      if (last === 'OK pong') return { ok: true };
    } catch (err) {
      last = 'ошибка: ' + err.message;
    }
    await sleep(500);
  }
  logInstall(logDir, `служба установлена, но pipe не отвечает; последний ответ: "${last}"`);
  return { ok: false, error: `Служба установлена, но не отвечает (ответ: ${last || 'нет'}). Лог: service.log в ProgramData` };
}

module.exports = { SERVICE_NAME, INSTALL_DIR, request, isReady, install, installScripts, isRunning };
