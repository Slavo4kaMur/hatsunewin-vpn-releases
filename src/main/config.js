'use strict';

module.exports = {
  API_BASE: process.env.HW_API || 'https://vpn.hatsunewin.online',
  API_BACKUP_BASE: process.env.HW_API_BACKUP || 'https://vpn.hatsune.win',
  API_IP_BASE: process.env.HW_API_IP || 'https://5.16.144.139:8443',
  API_PIN: 'A9:F0:AE:57:39:9B:C6:51:52:D6:27:0B:35:DD:5E:25:AD:13:E0:A1:54:76:EC:AF:F3:2C:A9:2C:4F:08:E9:AE',
  SITE_URL: 'https://vpn.hatsunewin.online',
  DONATE_URL: 'https://t.tb.ru/pm_short/9Zxpl7BtLQx',
  PROXY_PORT: 7898,
  CONTROLLER: '127.0.0.1:19091',
  APP_VERSION: require('../../package.json').version,

  CONFIG_INTERVAL_MIN: 5,

  UPDATE_FEEDS: {
    release:
      process.env.HW_UPDATE_URL ||
      'https://github.com/Slavo4kaMur/hatsunewin-vpn-releases/releases/latest/download',
    // Dev channel reads dev.yml from the rolling "dev" prerelease, so the
    // stable "latest" release (and its latest.yml) stays untouched.
    // Override with HW_UPDATE_URL_DEV when dev builds are published elsewhere.
    dev:
      process.env.HW_UPDATE_URL_DEV ||
      'https://github.com/Slavo4kaMur/hatsunewin-vpn-releases/releases/download/dev',
  },
  // Legacy default (release)
  UPDATE_FEED:
    process.env.HW_UPDATE_URL ||
    'https://github.com/Slavo4kaMur/hatsunewin-vpn-releases/releases/latest/download',

  SERVICE_CHECKS: [
    { id: 'google', name: 'Google', url: 'https://www.gstatic.com/generate_204' },
    { id: 'youtube', name: 'YouTube', url: 'https://www.youtube.com/generate_204' },
    { id: 'telegram', name: 'Telegram', url: 'https://web.telegram.org/' },
    { id: 'discord', name: 'Discord', url: 'https://discord.com/' },
    { id: 'github', name: 'GitHub', url: 'https://github.com/' },
    { id: 'instagram', name: 'Instagram', url: 'https://www.instagram.com/' },
    { id: 'openai', name: 'OpenAI', url: 'https://api.openai.com/' },
    { id: 'cloudflare', name: 'Cloudflare', url: 'https://www.cloudflare.com/cdn-cgi/trace' },
  ],

  MIHOMO: {
    version: 'v1.19.33',
    url: 'https://github.com/MetaCubeX/mihomo/releases/download/v1.19.33/mihomo-windows-amd64-v1.19.33.zip',
    mirror: 'https://vpn.hatsunewin.online/static/downloads/mihomo-windows-amd64-v1.19.33.zip',
    sha256: '6ab2180875f9f6fff8b19386d760daec257f66b45f72b3afc650634272fa837a',
  },

  GEOIP_URL: 'https://github.com/MetaCubeX/meta-rules-dat/releases/download/latest/geoip.dat',
  GEOSITE_URL: 'https://github.com/MetaCubeX/meta-rules-dat/releases/download/latest/geosite.dat',
};
