'use strict';

/*
 * Launch (or reuse) the debug-enabled browser used by msg-hunter.
 * Every tab in that browser is attached to by live.js, so visiting any URL
 * there gets auto-probed without running a scan.
 *
 *   node tools/launch-browser.js [panelUrl]
 */

const fs = require('fs');
const http = require('http');
const { spawn, spawnSync } = require('child_process');

const IS_WIN = process.platform === 'win32';
const CDP_PORT = Number(process.env.MH_CDP_PORT || 9335);
const PANEL_PORT = Number(process.env.MH_PANEL_PORT || 8788);
const HEADLESS = process.env.MH_HEADLESS != null
  ? !/^(0|false|no)$/i.test(process.env.MH_HEADLESS)
  : !IS_WIN;

function defaultBrowser() {
  if (IS_WIN) return 'C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe';
  for (const p of ['/usr/bin/google-chrome-stable', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']) {
    if (fs.existsSync(p)) return p;
  }
  return '/usr/bin/google-chrome-stable';
}

const BROWSER = process.env.MH_BROWSER_PATH || process.env.MH_BRAVE || defaultBrowser();
// Dedicated profile: must not share the DOM Hunter profile, otherwise a browser
// only opens a tab in the existing instance and never exposes CDP on this port.
const PROFILE = process.env.MH_BROWSER_PROFILE || (IS_WIN ? 'D:\\msg-hunter\\profile' : '/tmp/msg-hunter-profile');
const PANEL = process.argv[2] || ('http://127.0.0.1:' + PANEL_PORT + '/');
const OPEN_PANEL = process.env.MH_OPEN_PANEL != null
  ? process.env.MH_OPEN_PANEL === '1'
  : IS_WIN;

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function requestJson(host, port, path, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host, port, path, method: 'GET', timeout: timeoutMs || 1200 },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (d) => { body += d; });
        res.on('end', () => {
          if (res.statusCode < 200 || res.statusCode >= 300) {
            return reject(new Error('HTTP ' + res.statusCode));
          }
          try { resolve(JSON.parse(body)); }
          catch (e) { reject(new Error('bad JSON')); }
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

async function cdpVersion() {
  const hosts = ['::1', '127.0.0.1'];
  for (const host of hosts) {
    try {
      const v = await requestJson(host, CDP_PORT, '/json/version', 1200);
      if (v && v.webSocketDebuggerUrl) return v;
    } catch (e) {}
  }
  return null;
}

// If an older debug browser is still running with this profile, a new launch
// can hand its args to that existing process and never expose CDP on the port.
function stopStaleProfileBrowser() {
  try {
    if (IS_WIN) {
      const profile = String(PROFILE).replace(/'/g, "''");
      const ps =
        "Get-CimInstance Win32_Process -Filter \"Name='brave.exe'\" | " +
        "Where-Object { $_.CommandLine -and $_.CommandLine -like '*--user-data-dir=" + profile + "*' " +
        "-and $_.CommandLine -notlike '*--type=*' } | " +
        "ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }";
      const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], {
        windowsHide: true, stdio: 'ignore', timeout: 8000
      });
      return r && r.status === 0;
    }
    const r = spawnSync('pkill', ['-f', '--user-data-dir=' + PROFILE], { stdio: 'ignore', timeout: 5000 });
    return r && r.status === 0;
  } catch (e) {
    return false;
  }
}

async function waitForPanel(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await requestJson('127.0.0.1', PANEL_PORT, '/api/live', 1000);
      return true;
    } catch (e) {
      await sleep(250);
    }
  }
  return false;
}

async function main() {
  if (!fs.existsSync(BROWSER)) {
    console.error('Browser not found: ' + BROWSER);
    process.exit(1);
  }
  try { fs.mkdirSync(PROFILE, { recursive: true }); } catch (e) {}

  if (OPEN_PANEL) await waitForPanel(8000);

  const already = !!(await cdpVersion());
  if (already) {
    console.log('msg-hunter: debug browser already running on CDP ' + CDP_PORT);
    return;
  }
  stopStaleProfileBrowser();
  await sleep(350);

  const args = [
    '--user-data-dir=' + PROFILE,
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-allow-origins=*',
    '--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port=' + CDP_PORT
  ];
  if (HEADLESS) {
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
  args.push(OPEN_PANEL ? PANEL : 'about:blank');

  const child = spawn(BROWSER, args, { detached: true, stdio: 'ignore' });
  child.on('error', (e) => {
    console.error('Failed to launch browser: ' + e.message);
    process.exit(1);
  });
  child.unref();

  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const v = await cdpVersion();
    if (v) {
      console.log('msg-hunter: debug browser ready on CDP ' + CDP_PORT);
      return;
    }
    await sleep(500);
  }
  console.error('msg-hunter: debug browser did not expose CDP on ' + CDP_PORT +
    ' (profile ' + PROFILE + '). Close any browser window using that profile and retry.');
  process.exit(1);
}

main().catch((e) => {
  console.error('msg-hunter: ' + (e && e.message ? e.message : e));
  process.exit(1);
});
