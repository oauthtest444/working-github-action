'use strict';

const fs = require('fs');
const { spawn } = require('child_process');
const { httpJson } = require('./cdp');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const IS_WIN = process.platform === 'win32';

async function ensureBrowser(cfg, log) {
  log = log || (() => {});

  try {
    const v = await httpJson(cfg.debugPort, '/json/version');
    if (v && v.webSocketDebuggerUrl) {
      log('Attached to running browser (CDP ' + cfg.debugPort + ')');
      return { spawned: false, wsUrl: v.webSocketDebuggerUrl, version: v };
    }
  } catch (e) { /* not running yet */ }

  if (!fs.existsSync(cfg.bravePath)) {
    throw new Error('Browser not found: ' + cfg.bravePath);
  }
  fs.mkdirSync(cfg.profileDir, { recursive: true });

  const args = [
    '--remote-debugging-port=' + cfg.debugPort,
    '--user-data-dir=' + cfg.profileDir,
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-allow-origins=*'
  ];
  if (cfg.headless) {
    args.push(
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--disable-extensions',
      '--mute-audio',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--window-size=1365,900'
    );
  }
  args.push('about:blank');

  log('Launching browser with isolated profile: ' + cfg.profileDir);
  const child = spawn(cfg.bravePath, args, { detached: true, stdio: 'ignore' });
  child.unref();

  const deadline = Date.now() + 60000;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const v = await httpJson(cfg.debugPort, '/json/version');
      if (v && v.webSocketDebuggerUrl) {
        log('Browser ready: ' + (v.Browser || 'unknown version'));
        return { spawned: true, wsUrl: v.webSocketDebuggerUrl, version: v };
      }
    } catch (e) { lastErr = e; }
    await sleep(700);
  }
  throw new Error('Browser did not expose CDP on port ' + cfg.debugPort + ' — ' + (lastErr ? lastErr.message : 'timeout'));
}

module.exports = { ensureBrowser };
