'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const cfgMod = require('./config');
const { CDP } = require('./cdp');
const { ensureBrowser } = require('./launcher');
const { Collector } = require('./collector');
const { Scanner } = require('./scanner');
const { Reports } = require('./reports');
const { startPanel } = require('./panel');

function makeLogger(cfg) {
  const dir = path.join(cfg.root, 'logs');
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
  const file = path.join(dir, 'app.log');
  return function log(msg) {
    const line = '[' + new Date().toISOString() + '] ' + msg;
    console.log(line);
    try { fs.appendFileSync(file, line + '\n'); } catch (e) {}
  };
}

async function main() {
  const cfg = cfgMod.load();
  const log = makeLogger(cfg);
  try { fs.mkdirSync(cfg.reportDir, { recursive: true }); } catch (e) {}

  log('DOM Hunter starting');
  const b = await ensureBrowser(cfg, log);

  const cdp = await new CDP().connect(b.wsUrl);
  log('CDP connected');

  const collector = new Collector({ cdp, cfg, log });
  const reports = new Reports(cfg, log);
  const scanner = new Scanner({ collector, cfg, reports, log });

  await collector.start();
  log('Auto-attach enabled; waiting for tabs');

  startPanel({ cfg, collector, scanner, cdp, browserVersion: b.version, log });

  const openArg = process.argv.slice(2).find((a) => a.startsWith('http'));
  if (openArg) {
    setTimeout(async () => {
      try {
        const page = Array.from(collector.pages.values())[0];
        if (page) { log('Opening ' + openArg); await collector.navigate(page, openArg); }
      } catch (e) { log('open failed: ' + e.message); }
    }, 1500);
  }

  if (!process.env.DH_NO_LAUNCH_PANEL && process.platform === 'win32') {
    setTimeout(() => {
      try { spawn('cmd', ['/c', 'start', '', 'http://localhost:' + cfg.panelPort], { detached: true, stdio: 'ignore' }).unref(); } catch (e) {}
    }, 800);
  }

  process.on('SIGINT', () => {
    log('Stopping (Brave stays open)');
    process.exit(0);
  });
}

main().catch((e) => {
  console.error('FATAL: ' + e.message);
  try { console.error(e.stack); } catch (err) {}
  process.exit(1);
});
