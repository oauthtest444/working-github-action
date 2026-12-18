'use strict';

/*
 * End-to-end public-lab runner for msg-hunter live mode.
 *
 * Creates one CDP scan tab, lets live.js attach/inject hooks, then reuses that
 * tab for every target (clear -> navigate -> wait -> probe) so a run needs no
 * per-URL loopback connections. Records only strictly confirmed findings:
 *   f.executed && !f.selfExecuted && typeof f.sinkValue === 'string' && f.sinkValue
 *
 * Run with Windows Node: all CDP traffic is proxied through the local panel
 * (port 8788), keeping one keep-alive connection and avoiding the old 9333
 * Windows portproxy conflict:
 *   D:\dom-hunter\node\node.exe tools\run-public-labs.js --file=...
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { errorText } = require('../cdp-util');

const PANEL_PORT = Number(process.env.MH_PANEL_PORT || 8788);
const PANEL_HOST = process.env.MH_PANEL_HOST || '127.0.0.1';
const DEADLINE_MS = Number(process.env.RUN_DEADLINE_EPOCH || 0) * 1000;
const panelAgent = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: 15000,
  maxSockets: 2,
  maxFreeSockets: 2,
  timeout: 30000
});

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function pastDeadline(marginMs) {
  return DEADLINE_MS > 0 && Date.now() >= DEADLINE_MS - (marginMs || 0);
}

function budgetTimeout(defaultMs, floorMs) {
  if (!DEADLINE_MS) return defaultMs;
  const left = DEADLINE_MS - Date.now() - 2000;
  return Math.max(floorMs || 1500, Math.min(defaultMs, left));
}

function budgetError(message) {
  const err = new Error(message || 'run time budget reached');
  err.budget = true;
  return err;
}

function isTransientText(s) {
  return /EADDRINUSE|EADDRNOTAVAIL|ECONNRESET|ECONNREFUSED|EPIPE|socket hang up|timeout/i.test(String(s || ''));
}

function requestJsonOnce(host, port, method, p, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const req = http.request({
      host, port, path: p, method, agent: panelAgent,
      headers: payload
        ? { 'content-type': 'application/json', 'content-length': payload.length, connection: 'keep-alive' }
        : { connection: 'keep-alive' }
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { raw += d; });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          let detail = raw.slice(0, 200);
          try {
            const j = JSON.parse(raw);
            detail = j.error || j.note || detail;
          } catch (e) {}
          return reject(new Error('HTTP ' + res.statusCode + ': ' + detail));
        }
        try { resolve(raw ? JSON.parse(raw) : {}); } catch (e) { resolve(raw); }
      });
    });
    req.setTimeout(timeoutMs || 15000, () => req.destroy(new Error('timeout ' + method + ' ' + p)));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function requestJson(host, port, method, p, body, timeoutMs) {
  let lastErr = null;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      return await requestJsonOnce(host, port, method, p, body, timeoutMs);
    } catch (e) {
      lastErr = e;
      if (attempt >= 4 || !isTransientText(errorText(e))) break;
      await sleep(200 * attempt);
    }
  }
  throw lastErr;
}

function panel(method, p, body, timeoutMs) {
  return requestJson(PANEL_HOST, PANEL_PORT, method, p, body, timeoutMs);
}

async function liveTab(id) {
  const snap = await panel('GET', '/api/live', null, 15000);
  return { snap, tab: (snap.tabs || []).find((t) => t.id === id) || null };
}

async function waitForAttach(id, timeoutMs) {
  const start = Date.now();
  const limit = budgetTimeout(timeoutMs, 2000);
  const deadlineCapped = DEADLINE_MS > 0 && limit < timeoutMs;
  while (Date.now() - start < limit) {
    if (pastDeadline(1000)) throw budgetError('run time budget reached before scan tab attached');
    const { tab } = await liveTab(id);
    if (tab && tab.status === 'live') return tab;
    await sleep(500);
  }
  if (deadlineCapped && pastDeadline(2500)) throw budgetError('run time budget reached before scan tab attached');
  return null;
}

async function ensureScanTab(scan) {
  if (pastDeadline(1500)) throw budgetError('run time budget reached before scan tab creation');
  if (scan && scan.id) {
    try {
      const { tab } = await liveTab(scan.id);
      if (tab && tab.status === 'live') return scan.id;
    } catch (e) {}
    try { await panel('POST', '/api/live/close', { id: scan.id }, 5000); } catch (e) {}
    scan.id = null;
  }
  let lastErr = null;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      if (pastDeadline(1500)) throw budgetError('run time budget reached before scan tab creation');
      const r = await panel('POST', '/api/live/tabs', {}, 15000);
      if (!r || r.ok === false || !r.id) throw new Error((r && r.error) || 'panel did not return tab id');
      const id = String(r.id);
      const tab = await waitForAttach(id, 15000);
      if (!tab) {
        try { await panel('POST', '/api/live/close', { id }, 5000); } catch (e) {}
        throw new Error('live watcher did not attach to scan tab');
      }
      try { await panel('POST', '/api/live/activate', { id }, 5000); } catch (e) {}
      if (scan) scan.id = id;
      return id;
    } catch (e) {
      if (e && e.budget) throw e;
      lastErr = e;
      await sleep(300 * attempt);
    }
  }
  throw lastErr || new Error('could not create scan tab');
}

async function waitForLoad(id, prevLoadSeq, timeoutMs) {
  const start = Date.now();
  const limit = budgetTimeout(timeoutMs, 2000);
  const deadlineCapped = DEADLINE_MS > 0 && limit < timeoutMs;
  let lastTab = null;
  while (Date.now() - start < limit) {
    if (pastDeadline(1000)) throw budgetError('run time budget reached before page load completed');
    const { tab } = await liveTab(id);
    if (!tab) return null;
    lastTab = tab;
    const seq = Number(tab.loadSeq || 0);
    const url = String(tab.url || '');
    if (seq > prevLoadSeq && /^https?:/i.test(url) && !/^about:blank/i.test(url)) {
      await sleep(120);
      return (await liveTab(id)).tab || tab;
    }
    await sleep(250);
  }
  if (deadlineCapped && pastDeadline(2500)) throw budgetError('run time budget reached before page load completed');
  return lastTab;
}

async function waitForListenersOrSettle(id, timeoutMs) {
  const start = Date.now();
  const limit = budgetTimeout(timeoutMs, 2000);
  const deadlineCapped = DEADLINE_MS > 0 && limit < timeoutMs;
  let tab = null;
  while (Date.now() - start < limit) {
    if (pastDeadline(1000)) throw budgetError('run time budget reached before page settled');
    const r = await liveTab(id);
    tab = r.tab;
    if (tab && (tab.listeners || []).length > 0) {
      // Give the page bus a short moment to register any additional listeners.
      await sleep(1200);
      return (await liveTab(id)).tab;
    }
    await sleep(300);
  }
  if (deadlineCapped && pastDeadline(2500)) throw budgetError('run time budget reached before page settled');
  return tab;
}

async function waitForProbeFinish(id, afterAt, timeoutMs) {
  const start = Date.now();
  const limit = budgetTimeout(timeoutMs, 2000);
  const deadlineCapped = DEADLINE_MS > 0 && limit < timeoutMs;
  let tab = null;
  while (Date.now() - start < limit) {
    const r = await liveTab(id);
    tab = r.tab;
    if (tab && !tab.probing && tab.probe && !tab.probe.running && (tab.probe.at || 0) >= afterAt) return tab;
    if (pastDeadline(1000)) throw budgetError('run time budget reached before probe completed');
    await sleep(500);
  }
  if (deadlineCapped && pastDeadline(2500)) throw budgetError('run time budget reached before probe completed');
  return tab;
}

function strictConfirmed(f) {
  return !!(f && f.executed === true && f.selfExecuted !== true &&
    typeof f.sinkValue === 'string' && f.sinkValue.length > 0);
}

function findingKey(f) {
  return [f.route || '', f.source || '', f.sink || '', f.probeType || '', f.probeChannel || '', f.sinkValue || ''].join('|');
}

function conciseFinding(f) {
  return {
    id: f.id || '',
    type: f.type || '',
    source: f.source || '',
    sink: f.sink || '',
    sinkValue: f.sinkValue || '',
    probeType: f.probeType || '',
    probeChannel: f.probeChannel || '',
    probeField: f.probeField || '',
    messageOrigin: f.messageOrigin || '',
    sourceWindow: f.sourceWindow || '',
    guard: f.guard || null,
    executed: f.executed === true,
    selfExecuted: f.selfExecuted === true,
    route: f.route || '',
    at: f.at || ''
  };
}

async function testOne(scan, lab, opts) {
  const startedAt = Date.now();
  const result = {
    name: lab.name || lab.url,
    url: lab.url,
    category: lab.category || '',
    expected: lab.expected || '',
    status: 'ERROR',
    confirmed: 0,
    signals: 0,
    uniqueConfirmed: [],
    listeners: 0,
    probe: null,
    note: ''
  };
  try {
    if (pastDeadline(1500)) throw new Error('run time budget reached before test started');
    const id = await ensureScanTab(scan);
    result.tabId = id;

    const clr = await panel('POST', '/api/live/clear', { id }, 25000);
    if (!clr || clr.ok === false) throw new Error((clr && clr.error) || 'live clear failed');
    const before = await liveTab(id);
    if (!before.tab) throw new Error('scan tab disappeared');
    const prevLoadSeq = Number(before.tab.loadSeq || 0);

    const nav = await panel('POST', '/api/live/navigate', { id, url: lab.url }, 15000);
    if (!nav || nav.ok === false) throw new Error((nav && nav.error) || 'navigate failed');
    let tab = await waitForLoad(id, prevLoadSeq, opts.loadTimeout || 25000);
    if (!tab) throw new Error('tab missing after navigation');
    const loaded = String(tab.url || '');
    if (!/^https?:/i.test(loaded)) throw new Error('navigation did not load an http(s) page (' + loaded + ')');
    result.loadedUrl = loaded;
    result.title = tab.title || '';

    tab = await waitForListenersOrSettle(id, opts.listenerWait || 12000);
    result.listeners = (tab && tab.listeners || []).length;

    // If auto-probe is already running, let it finish. Otherwise trigger one strict run.
    const probeStart = Date.now();
    let probeAfterAt = probeStart - 1000;
    if (tab && (tab.probing || (tab.probe && tab.probe.running))) {
      probeAfterAt = 0;
      tab = await waitForProbeFinish(id, 0, opts.probeTimeout || 45000);
    } else {
      try {
        await panel('POST', '/api/live/probe', { id }, 60000);
        tab = await waitForProbeFinish(id, probeAfterAt, opts.probeTimeout || 45000);
      } catch (e) {
        if (e && e.budget) throw e;
        if (String(e && e.message || '').indexOf('probe already running') !== -1) {
          probeAfterAt = 0;
          tab = await waitForProbeFinish(id, 0, opts.probeTimeout || 45000);
        } else {
          result.note += 'probe API: ' + e.message + ' ';
        }
      }
    }
    const probeComplete = !!(tab && tab.probe && tab.probe.running === false &&
      (tab.probe.at || 0) >= probeAfterAt);
    if (!probeComplete && DEADLINE_MS > 0 && Date.now() >= DEADLINE_MS - 3500) {
      throw budgetError('run time budget reached before probe completed');
    }

    result.probe = tab && tab.probe ? tab.probe : null;
    const findings = (tab && tab.findings) || [];
    result.signals = findings.filter((f) => f && f.probe).length;
    const seen = new Set();
    for (const f of findings) {
      if (!strictConfirmed(f)) continue;
      const k = findingKey(f);
      if (seen.has(k)) continue;
      seen.add(k);
      result.uniqueConfirmed.push(conciseFinding(f));
    }
    result.confirmed = result.uniqueConfirmed.length;
    const flowSeen = new Set();
    result.uniqueFlows = [];
    for (const f of result.uniqueConfirmed) {
      const handler = (f.guard && f.guard.handler) || '';
      const fk = (handler ? handler.replace(/\s+/g, ' ') + '|' : f.source + '|') + f.sink;
      if (flowSeen.has(fk)) continue;
      flowSeen.add(fk);
      result.uniqueFlows.push(f);
    }
    result.flows = result.uniqueFlows.length;
    result.status = result.confirmed > 0 ? 'CONFIRMED' : (result.signals > 0 ? 'SIGNAL_ONLY' : 'NO_FINDING');
  } catch (e) {
    result.note += errorText(e);
    if ((e && e.budget) || pastDeadline(0)) {
      result.deadline = true;
      if (result.note.indexOf('run time budget') === -1) result.note += ' (run time budget reached)';
    }
  }
  result.ms = Date.now() - startedAt;
  return result;
}

function loadLabs(argv) {
  let file = '';
  const single = [];
  for (const a of argv) {
    if (a.indexOf('--file=') === 0) file = a.slice(7);
    if (a.indexOf('--url=') === 0) single.push(a.slice(6));
  }
  if (single.length) return single.map((u) => ({ name: u, url: u }));
  if (!file) file = process.env.MH_LABS_FILE || '';
  if (file) {
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : (parsed.labs || []);
  }
  return [
    { name: 'PortSwigger: DOM XSS using web messages', category: 'PortSwigger', url: 'https://0a9600ad0406089b81940c9300160047.web-security-academy.net/' },
    { name: 'PortSwigger: DOM XSS using web messages and a JavaScript URL', category: 'PortSwigger', url: 'https://0a3b002304f392c78c91d4150033006f.web-security-academy.net/' },
    { name: 'PortSwigger: DOM XSS using web messages and JSON.parse', category: 'PortSwigger', url: 'https://0abb001a036d467380e80de50075007c.web-security-academy.net/' }
  ];
}

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

function writeReports(results, outDir, prefix, startedAt) {
  const jsonPath = path.join(outDir, prefix + '.json');
  writeAtomic(jsonPath, JSON.stringify({
    startedAt: startedAt || null,
    at: new Date().toISOString(),
    total: results.length,
    confirmed: results.filter((r) => r.confirmed > 0).length,
    deadlineReached: pastDeadline(0) || results.some((r) => r && r.deadline === true),
    results
  }, null, 2));
  const lines = [];
  lines.push('# MSG Hunter scan results');
  lines.push('');
  lines.push('Strict confirmation rule: `f.executed && !f.selfExecuted && non-empty f.sinkValue`.');
  lines.push('');
  lines.push('- Tested: ' + results.length);
  lines.push('- Confirmed URLs: ' + results.filter((r) => r.confirmed > 0).length);
  lines.push('- Confirmed logical flows: ' + results.reduce((n, r) => n + (r.flows || 0), 0));
  lines.push('- Signal-only URLs: ' + results.filter((r) => r.status === 'SIGNAL_ONLY').length);
  lines.push('- No finding: ' + results.filter((r) => r.status === 'NO_FINDING').length);
  lines.push('- Errors: ' + results.filter((r) => r.status === 'ERROR').length);
  lines.push('');
  lines.push('| URL | Status | Flows | Rows | Signals | Listeners | Probe |');
  lines.push('|---|---|---:|---:|---:|---:|---|');
  for (const r of results) {
    const pr = r.probe ? (r.probe.running ? 'running' : (r.probe.error ? 'error:' + r.probe.error : ((r.probe.count || 0) + ' probes/' + ((r.probe.types || []).length) + ' types'))) : '-';
    const label = String(r.url || r.name || '').replace(/\|/g, '\\|');
    lines.push('| ' + label + ' | ' + r.status + ' | ' + (r.flows || 0) + ' | ' + r.confirmed + ' | ' + r.signals + ' | ' + r.listeners + ' | ' + String(pr).replace(/\|/g, '\\|') + ' |');
  }
  for (const r of results) {
    if (!(r.uniqueFlows || []).length) continue;
    lines.push('');
    lines.push('## ' + r.url);
    lines.push('');
    for (const f of r.uniqueFlows) {
      lines.push('- `' + f.source + '` -> `' + f.sink + '` (probe type `' + f.probeType + '`; executed token present in sinkValue)');
    }
  }
  const mdPath = path.join(outDir, prefix + '.md');
  writeAtomic(mdPath, lines.join('\n') + '\n');
  return { jsonPath, mdPath };
}

(async () => {
  const startedAt = new Date().toISOString();
  const argv = process.argv.slice(2);
  let only = '';
  let outDirArg = '';
  let prefixArg = '';
  for (const a of argv) {
    if (a.indexOf('--only=') === 0) only = a.slice(7);
    if (a.indexOf('--outdir=') === 0) outDirArg = a.slice(9);
    if (a.indexOf('--prefix=') === 0) prefixArg = a.slice(9);
  }
  let labs = loadLabs(argv);
  if (only) {
    const set = new Set(only.split(','));
    labs = labs.filter((l, i) => set.has(String(i)) || set.has(l.name) || set.has(l.url));
  }
  if (!labs.length) throw new Error('no labs specified');
  const outDir = outDirArg || process.env.MH_OUT_DIR || path.join(__dirname, '..', 'labs');
  const prefix = prefixArg || process.env.MH_OUT_PREFIX || 'public-lab-results';
  const results = [];
  const scan = { id: null };
  let panelFailures = 0;
  const panelDownText = (s) => /ECONNREFUSED|ECONNRESET|EPIPE|socket hang up|connect .*failed/i.test(String(s || ''));
  // Write an empty report immediately so a hard kill still leaves valid output.
  writeReports(results, outDir, prefix, startedAt);
  try {
    if (!pastDeadline(2000)) await ensureScanTab(scan);
    for (const lab of labs) {
      if (pastDeadline(3000)) {
        console.log('DEADLINE reached; stopping with ' + results.length + '/' + labs.length + ' completed');
        break;
      }
      console.log('TEST ' + lab.name + ' ' + lab.url);
      let r = await testOne(scan, lab, {});
      if (r.status === 'ERROR' && !r.deadline && !pastDeadline(3000)) {
        try {
          await ensureScanTab(scan);
          r = await testOne(scan, lab, {});
        } catch (e) {
          r.note = (r.note + '; retry: ' + errorText(e)).trim();
        }
      }
      results.push(r);
      console.log(JSON.stringify({ status: r.status, flows: r.flows, confirmed: r.confirmed, signals: r.signals, listeners: r.listeners, probe: r.probe && { count: r.probe.count, types: r.probe.types, matched: r.probe.matched, executedTypes: r.probe.executedTypes, error: r.probe.error }, note: r.note, ms: r.ms }));
      writeReports(results, outDir, prefix, startedAt);
      if (r.status === 'ERROR' && !r.deadline && panelDownText(r.note)) {
        panelFailures++;
        if (panelFailures >= 3) {
          throw new Error('MSG Hunter panel unavailable after ' + panelFailures + ' consecutive failures: ' + r.note);
        }
      } else {
        panelFailures = 0;
      }
      if (pastDeadline(0)) break;
    }
  } finally {
    // Persist progress before cleanup even if the watcher is slow.
    writeReports(results, outDir, prefix, startedAt);
    if (scan.id) {
      try { await panel('POST', '/api/live/close', { id: scan.id }, budgetTimeout(10000, 1500)); } catch (e) {}
    }
  }
  const paths = writeReports(results, outDir, prefix, startedAt);
  console.log('DEADLINE_REACHED=' + (pastDeadline(0) ? '1' : '0'));
  console.log('WROTE ' + paths.mdPath);
  console.log('WROTE ' + paths.jsonPath);
})().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
