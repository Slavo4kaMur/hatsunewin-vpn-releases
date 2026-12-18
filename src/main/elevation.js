'use strict';

const { app } = require('electron');
const { execFile } = require('child_process');

function isElevated() {
  return new Promise((resolve) => {
    execFile('whoami.exe', ['/groups'], { windowsHide: true, timeout: 10000 }, (err, stdout) => {
      if (err) {
        resolve(false);
        return;
      }
      resolve(stdout.includes('S-1-16-12288'));
    });
  });
}

function quoteArg(value) {
  const text = String(value);
  if (!/[\s"]/.test(text)) return text;
  return '"' + text.replace(/"/g, '\\"') + '"';
}

/**
 * Перезапускает приложение с правами администратора.
 * extraArgs — например ['--connect-tun'].
 */
function relaunchElevated(extraArgs = []) {
  return new Promise((resolve) => {
    const args = [];
    if (!app.isPackaged) {
      args.push(app.getAppPath());
    }
    args.push('--elevated', ...extraArgs);
    const argLine = args.map(quoteArg).join(' ');
    const command = [
      `$ErrorActionPreference = 'Stop'`,
      `Start-Process -FilePath ${quoteArg(process.execPath)} -ArgumentList ${quoteArg(argLine)} -Verb RunAs`,
    ].join('; ');

    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command],
      { windowsHide: true, timeout: 60000 },
      (err, stdout, stderr) => {
        if (err) {
          const message = (stderr || err.message || '').toLowerCase();
          const cancelled = message.includes('canceled') || message.includes('cancelled') || message.includes('отмен');
          resolve({ ok: false, cancelled, error: cancelled ? 'Запрос прав отменён' : (stderr || err.message) });
          return;
        }
        resolve({ ok: true });
      }
    );
  });
}

module.exports = { isElevated, relaunchElevated };
