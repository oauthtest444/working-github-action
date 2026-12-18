'use strict';

const fs = require('fs');
const path = require('path');

const IS_WIN = process.platform === 'win32';
const ROOT = path.resolve(__dirname, '..', '..');       // dom-hunter/
const CONFIG_PATH = path.join(ROOT, 'config.json');

const DEFAULTS = {
  bravePath: IS_WIN
    ? 'C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe'
    : '/usr/bin/google-chrome-stable',
  profileDir: IS_WIN ? 'D:\\dom-hunter\\profile' : '/tmp/dom-hunter-profile',
  debugPort: 9334,
  panelPort: 8787,
  reportDir: path.join(ROOT, 'hunt-reports'),
  autoScan: true,
  autoCanary: true,
  captureResponses: false,
  hookEval: true,
  execProbe: true,
  execMaxPerRoute: 4,
  execTimeoutMs: 2600,
  discordWebhookUrl: '',
  blockedOrigins: [],
  blockedParams: {}
};

function normalizeOrigin(raw) {
  let s = String(raw == null ? '' : raw).trim().toLowerCase();
  if (!s) return '';
  if (s.indexOf('*') !== -1) {
    s = s.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    return s;
  }
  try {
    const u = new URL(s);
    if (u.origin && u.origin !== 'null') return u.origin.toLowerCase();
  } catch (e) {}
  return s.replace(/\/+$/, '');
}

function normalizeParamName(raw) {
  let s = String(raw == null ? '' : raw).trim();
  while (s.charAt(0) === '?' || s.charAt(0) === '#') s = s.slice(1);
  s = s.trim();
  if (!s || s.length > 64) return '';
  if (s === '__dh_canary') return '';
  if (/[\s&=]/.test(s)) return '';
  return s;
}

function sanitizeBlockedParams(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const rawOrigin of Object.keys(raw)) {
    const origin = normalizeOrigin(rawOrigin);
    if (!origin) continue;
    const list = Array.isArray(raw[rawOrigin]) ? raw[rawOrigin] : [];
    const clean = [];
    for (const p of list) {
      const name = normalizeParamName(p);
      if (name && !clean.includes(name)) clean.push(name);
    }
    if (!clean.length) continue;
    if (!out[origin]) out[origin] = [];
    for (const name of clean) if (!out[origin].includes(name)) out[origin].push(name);
  }
  return out;
}

function originMatchesUrl(pattern, url) {
  const key = String(pattern || '').trim().toLowerCase();
  if (!key || !url) return false;
  let origin = '';
  let host = '';
  try {
    const u = new URL(url);
    origin = u.origin.toLowerCase();
    host = u.hostname.toLowerCase();
  } catch (e) { return false; }
  if (origin === 'null') return false;
  if (key === origin || key === host) return true;
  if (key.indexOf('*') !== -1) {
    const hostPart = key.replace(/^https?:\/\//, '').replace(/^\.?\*\.?/, '').replace(/[:/].*$/, '');
    if (!hostPart) return false;
    return host === hostPart || host.endsWith('.' + hostPart);
  }
  if (key.indexOf('http://') === 0 || key.indexOf('https://') === 0) {
    try { return new URL(key).origin.toLowerCase() === origin; } catch (e) { return false; }
  }
  return host === key || host.endsWith('.' + key);
}

function paramsForUrl(cfg, url) {
  const out = new Set();
  if (!cfg || !url || !cfg.blockedParams || typeof cfg.blockedParams !== 'object') return out;
  for (const originKey of Object.keys(cfg.blockedParams)) {
    if (!originMatchesUrl(originKey, url)) continue;
    const list = cfg.blockedParams[originKey];
    if (!Array.isArray(list)) continue;
    for (const p of list) {
      const name = normalizeParamName(p);
      if (name) out.add(name);
    }
  }
  return out;
}

function blockedParamsFor(cfg, url) {
  return Array.from(paramsForUrl(cfg, url));
}

function isParamBlocked(cfg, url, key) {
  const k = String(key == null ? '' : key).trim();
  if (!k) return false;
  return paramsForUrl(cfg, url).has(k);
}

function load() {
  let disk = {};
  try { disk = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch (e) { disk = {}; }
  const cfg = Object.assign({}, DEFAULTS, disk);

  // Environment overrides for CI and local Linux runs.
  if (process.env.DH_BROWSER_PATH) cfg.bravePath = process.env.DH_BROWSER_PATH;
  if (process.env.DH_PROFILE_DIR) cfg.profileDir = process.env.DH_PROFILE_DIR;
  if (process.env.DH_DEBUG_PORT) cfg.debugPort = Number(process.env.DH_DEBUG_PORT) || cfg.debugPort;
  if (process.env.DH_PANEL_PORT) cfg.panelPort = Number(process.env.DH_PANEL_PORT) || cfg.panelPort;
  if (process.env.DH_REPORT_DIR) cfg.reportDir = process.env.DH_REPORT_DIR;
  if (process.env.DOM_HUNTER_WEBHOOK) cfg.discordWebhookUrl = String(process.env.DOM_HUNTER_WEBHOOK).trim();
  if (process.env.DH_DISCORD_WEBHOOK) cfg.discordWebhookUrl = String(process.env.DH_DISCORD_WEBHOOK).trim();
  if (process.env.DH_HEADLESS != null) cfg.headless = !/^(0|false|no)$/i.test(process.env.DH_HEADLESS);
  else cfg.headless = !IS_WIN;

  cfg.blockedOrigins = Array.isArray(cfg.blockedOrigins) ? cfg.blockedOrigins : [];
  cfg.blockedParams = sanitizeBlockedParams(cfg.blockedParams);
  cfg.discordWebhookUrl = typeof cfg.discordWebhookUrl === 'string' ? cfg.discordWebhookUrl.trim() : '';
  cfg.authHeadersFile = process.env.DH_AUTH_HEADERS_FILE ||
    path.resolve(ROOT, '..', 'headers.txt');
  cfg.profileDir = path.resolve(ROOT, cfg.profileDir);
  cfg.reportDir = path.resolve(ROOT, cfg.reportDir);
  cfg.root = ROOT;
  return cfg;
}

function save(cfg) {
  const out = {};
  for (const k of Object.keys(DEFAULTS)) out[k] = cfg[k];
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(out, null, 2));
}

// No regex. Exact origin, wildcard subdomain, or URL prefix.
function isBlocked(cfg, url) {
  if (!url) return false;
  let host = '';
  let href = url;
  try { const u = new URL(url); host = u.hostname.toLowerCase(); } catch (e) { return false; }
  for (const raw of cfg.blockedOrigins) {
    const e = String(raw || '').trim().toLowerCase();
    if (!e) continue;
    if (e.includes('*')) {
      const hostPart = e.replace(/^https?:\/\//, '').replace(/^\.?\*\.?/, '');
      if (host === hostPart || host.endsWith('.' + hostPart)) return true;
      continue;
    }
    if (e.startsWith('http://') || e.startsWith('https://')) {
      if (href.toLowerCase().startsWith(e)) return true;
      continue;
    }
    if (host === e || host.endsWith('.' + e)) return true;
  }
  return false;
}

module.exports = {
  ROOT,
  CONFIG_PATH,
  DEFAULTS,
  load,
  save,
  isBlocked,
  normalizeOrigin,
  normalizeParamName,
  sanitizeBlockedParams,
  originMatchesUrl,
  paramsForUrl,
  blockedParamsFor,
  isParamBlocked
};
