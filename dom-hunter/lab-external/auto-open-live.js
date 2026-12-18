'use strict';

/*
 * Auto-open live URLs in DOM Hunter's headless browser, one by one.
 *
 * Normally invoked through ../test-dom-hunter.sh, or directly:
 *   node dom-hunter/lab-external/auto-open-live.js urls.txt out.json
 *
 * For each URL:
 *   1. opens a new tab in the DOM Hunter browser (CDP 9334)
 *   2. waits for DOM Hunter to attach
 *   3. navigates to the URL
 *   4. waits for auto-scan (pass 1 -> canary pass -> execution probe -> restore)
 *   5. collects findings for that route from the DOM Hunter panel (8787)
 *   6. prints a one-line result and writes results incrementally
 *   7. closes the tab and continues
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const WebSocket = require(path.join(__dirname, '..', 'app', 'node_modules', 'ws'));
const { isConfirmedFinding } = require('../app/src/confirm');

const HOST = process.env.DH_PANEL_HOST || '127.0.0.1';
const DEBUG_PORT = Number(process.env.DH_DEBUG_PORT || 9334);
const PANEL_PORT = Number(process.env.DH_PANEL_PORT || 8787);
const SCAN_TIMEOUT_MS = Number(process.env.DH_SCAN_TIMEOUT_MS || 20000);
const DEADLINE_MS = Number(process.env.RUN_DEADLINE_EPOCH || 0) * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function pastDeadline(marginMs) {
  return DEADLINE_MS > 0 && Date.now() >= DEADLINE_MS - (marginMs || 0);
}

function req(port, method, p, body) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : Buffer.from(JSON.stringify(body));
    const r = http.request({
      host: HOST, port, path: p, method,
      headers: payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}
    }, (res) => {
      let b = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { b += d; });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) return reject(new Error('HTTP ' + res.statusCode + ' ' + p + ' ' + b.slice(0, 120)));
        try { resolve(b ? JSON.parse(b) : {}); } catch (e) { resolve(b); }
      });
    });
    r.setTimeout(15000, () => r.destroy(new Error('timeout ' + p)));
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });
}

const getState = () => req(PANEL_PORT, 'GET', '/api/state');

function routeKey(raw) {
  try {
    const u = new URL(String(raw));
    return u.origin + u.pathname;
  } catch (e) {
    return '';
  }
}

async function waitForAttach(targetId, timeoutMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (pastDeadline(1500)) return null;
    const st = await getState().catch(() => null);
    const p = st && st.pages && st.pages.find((x) => x.targetId === targetId);
    if (p) return p;
    await sleep(150);
  }
  return null;
}

function connectWs(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { perMessageDeflate: false });
    ws.once('open', () => {
      let nextId = 1;
      const pending = new Map();
      ws.on('message', (raw) => {
        let m;
        try { m = JSON.parse(raw.toString()); } catch (e) { return; }
        if (m.id && pending.has(m.id)) {
          const p = pending.get(m.id);
          pending.delete(m.id);
          m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result);
        }
      });
      resolve({
        ws,
        send: (method, params) => new Promise((a, b) => {
          const id = nextId++;
          pending.set(id, { resolve: a, reject: b });
          ws.send(JSON.stringify({ id, method, params: params || {} }));
        })
      });
    });
    ws.once('error', reject);
  });
}

function conciseFinding(f) {
  const ex = f.execution || null;
  return {
    id: f.id || '', type: f.type || '', source: f.source || '', sink: f.sink || '',
    confidence: f.confidence || '', status: f.status || '', route: f.route || '',
    evidence: f.evidence ? { value: String(f.evidence.value || '').slice(0, 200), taint: f.evidence.taint, marker: f.evidence.marker } : null,
    execution: ex ? {
      status: ex.status || '', verdict: ex.verdict || '', reason: ex.reason || '',
      method: ex.method || '', payload: String(ex.payload || '').slice(0, 200),
      attempts: (ex.attempts || []).map((a) => ({
        kind: a.kind, confirmed: !!a.confirmed, sourceRead: !!a.sourceRead,
        reachedSink: !!a.reachedSink, rawPayloadInSink: !!a.rawPayloadInSink,
        csp: String(a.csp || '').slice(0, 160)
      }))
    } : null
  };
}

async function runUrl(url) {
  const startedAt = Date.now();
  const out = { url, host: '', at: new Date().toISOString(), status: 'ERROR', findings: [], notes: [] };
  let target = null;
  let c = null;
  try {
    const u = new URL(url);
    out.host = u.hostname;
    const targetRoute = routeKey(url);
    const st0 = await getState();
    if (!st0 || !st0.settings || !st0.settings.autoScan) {
      await req(PANEL_PORT, 'POST', '/api/settings', { autoScan: true, autoCanary: true });
    }
    const beforeIds = new Set((st0 && st0.findings || []).map((f) => f.id).filter(Boolean));
    target = await req(DEBUG_PORT, 'PUT', '/json/new?about:blank');
    if (!target || !target.id) throw new Error('no tab created');
    const attached = await waitForAttach(target.id, 15000);
    if (!attached) throw new Error('DOM Hunter did not attach to new tab');
    const wsUrl = String(target.webSocketDebuggerUrl || '').replace(/\/\/localhost(?=[:/])/i, '//127.0.0.1');
    c = await connectWs(wsUrl);
    await c.send('Page.enable');
    await c.send('Runtime.enable');
    await c.send('Page.navigate', { url });

    let lastPage = null, stableSince = 0, lastKey = '';
    let deadlineAborted = false;
    const t0 = Date.now();
    const scanTimeout = DEADLINE_MS
      ? Math.min(SCAN_TIMEOUT_MS, Math.max(3000, DEADLINE_MS - Date.now() - 1500))
      : SCAN_TIMEOUT_MS;
    while (Date.now() - t0 < scanTimeout) {
      if (pastDeadline(1000)) { deadlineAborted = true; break; }
      const st = await getState().catch(() => null);
      const p = st && st.pages && st.pages.find((x) => x.targetId === target.id);
      if (p) {
        lastPage = p;
        const key = [p.scan && p.scan.pass, p.scan && p.scan.settled, p.execState || '', p.lastScan && p.lastScan.at].join('|');
        const done = p.scan && p.scan.settled && !p.execState && (
          p.scan.pass === 2 ||
          (p.scan.pass === 1 && p.lastScan && p.lastScan.pass === 1 && p.lastScan.at && Date.now() - p.lastScan.at > 1800)
        );
        if (done) {
          if (key === lastKey) {
            if (!stableSince) stableSince = Date.now();
            if (Date.now() - stableSince >= 1000) break;
          } else { lastKey = key; stableSince = 0; }
        } else { lastKey = key; stableSince = 0; }
      }
      await sleep(200);
    }
    await sleep(250);
    const st = await getState();
    const p = (st.pages || []).find((x) => x.targetId === target.id) || lastPage;
    if (!p) throw new Error('DOM Hunter page state missing after navigation');
    const allFindings = st.findings || [];
    const findings = allFindings.filter((f) => {
      if (!f) return false;
      if (f.host !== out.host) return false;
      if (routeKey(f.route) === targetRoute) return true;
      return f.id && !beforeIds.has(f.id);
    });
    out.findings = findings.map(conciseFinding);
    out.page = p ? {
      url: p.url, title: p.title, scan: p.scan, lastScan: p.lastScan,
      sources: (p.sources || []).map((s) => ({ key: s.key, kind: s.kind, value: String(s.value || '').slice(0, 120), absent: !!s.absent })),
      flows: (p.flows || []).slice(-20).map((f) => ({ sink: f.sink, value: String(f.value || '').slice(0, 160), hits: f.hits }))
    } : null;
    const confirmed = out.findings.filter(isConfirmedFinding).length;
    if (deadlineAborted && confirmed === 0) {
      throw new Error('run time budget reached before scan completed');
    }
    out.status = confirmed > 0 ? 'CONFIRMED' : (out.findings.length > 0 ? 'FLOW_ONLY' : 'NO_FINDING');
    out.durationMs = Date.now() - startedAt;
  } catch (e) {
    out.error = e.message;
    out.durationMs = Date.now() - startedAt;
  } finally {
    try { if (c && c.ws) c.ws.close(); } catch (e) {}
    if (target && target.id) {
      try { await req(DEBUG_PORT, 'GET', '/json/close/' + encodeURIComponent(target.id)); } catch (e) {}
    }
  }
  return out;
}

function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file);
}

function writeTextAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

function routePathKey(raw) {
  try {
    const u = new URL(String(raw));
    return u.origin + u.pathname;
  } catch (e) {
    return String(raw || '');
  }
}

function buildRouteResultsText(results) {
  const entries = [];
  const byKey = new Map();
  for (const r of results) {
    const scan = r && r.page && r.page.scan;
    if (!scan) continue;
    const base = scan.baseUrl || r.url || '';
    const key = routePathKey(base) || base || r.url || 'unknown';
    let e = byKey.get(key);
    if (!e) {
      e = { route: key, runtime: new Set(), tested: new Set() };
      byKey.set(key, e);
      entries.push(e);
    }
    for (const k of scan.runtimeKeys || []) {
      if (k && k !== '__dh_canary') e.runtime.add(String(k));
    }
    for (const k of scan.testedKeys || []) {
      if (k && k !== '__dh_canary') e.tested.add(String(k));
    }
  }

  const lines = [];
  lines.push('# dom hunter route runtime parameter results');
  lines.push('');
  lines.push('generated: ' + new Date().toISOString());
  lines.push('');
  if (!entries.length) {
    lines.push('no routes with runtime parameter scan data.');
    lines.push('');
  }

  const seenRuntime = new Set();
  const seenTested = new Set();
  const sortKeys = (set) => Array.from(set).sort((a, b) => a.localeCompare(b));
  entries.forEach((e, i) => {
    const runtime = sortKeys(e.runtime);
    const tested = sortKeys(e.tested);
    const runtimeTested = runtime.filter((k) => e.tested.has(k));
    const newRuntime = runtime.filter((k) => !seenRuntime.has(k));
    const newTested = tested.filter((k) => !seenTested.has(k));
    const earlierRuntime = runtime.length - newRuntime.length;
    for (const k of runtime) seenRuntime.add(k);
    for (const k of tested) seenTested.add(k);

    lines.push('## route ' + (i + 1) + ': ' + e.route);
    lines.push('');
    lines.push('- runtime live/active parameters tested: ' + runtimeTested.length);
    lines.push('- runtime live/active parameters found: ' + runtime.length);
    lines.push('- new unique runtime parameters on this route (' + newRuntime.length + '):');
    if (newRuntime.length) {
      for (const k of newRuntime) lines.push('  - ' + k);
    } else {
      lines.push('  - none');
    }
    if (earlierRuntime > 0) {
      lines.push('- already reported on earlier routes: ' + earlierRuntime);
    }
    lines.push('- canary-tested parameters: ' + tested.length);
    lines.push('- new tested parameters on this route (' + newTested.length + '):');
    if (newTested.length) {
      for (const k of newTested) lines.push('  - ' + k);
    } else {
      lines.push('  - none');
    }
    lines.push('');
  });

  if (entries.length) {
    const allRuntime = sortKeys(seenRuntime);
    lines.push('## summary');
    lines.push('');
    lines.push('- routes with runtime parameter data: ' + entries.length);
    lines.push('- unique runtime parameters across all routes: ' + allRuntime.length);
    lines.push('- unique runtime parameter names:');
    if (allRuntime.length) {
      for (const k of allRuntime) lines.push('  - ' + k);
    } else {
      lines.push('  - none');
    }
    lines.push('');
  }

  const noScan = results.filter((r) => !(r && r.page && r.page.scan));
  if (noScan.length) {
    lines.push('## routes without runtime parameter scan data (' + noScan.length + ')');
    lines.push('');
    for (const r of noScan) {
      lines.push('- ' + ((r && r.url) || '') + ' [' + ((r && r.status) || 'UNKNOWN') + ']' +
        (r && r.error ? ' error: ' + r.error : ''));
    }
    lines.push('');
  }
  return lines.join('\n') + '\n';
}

async function main() {
  const urlsPath = process.argv[2] || path.join(__dirname, 'live-urls.txt');
  const outPath = process.argv[3] || path.join(__dirname, 'auto-open-results.json');
  const routeResultsPath = path.join(path.dirname(outPath), 'dom-hunter-route-results.md');
  const urls = fs.readFileSync(urlsPath, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
  console.log('Auto-opening ' + urls.length + ' URL(s) from ' + urlsPath);
  const results = [];
  const writeResults = () => {
    writeJsonAtomic(outPath, {
      at: new Date().toISOString(),
      total: results.length,
      confirmed: results.filter((x) => x.status === 'CONFIRMED').length,
      flowOnly: results.filter((x) => x.status === 'FLOW_ONLY').length,
      noFinding: results.filter((x) => x.status === 'NO_FINDING').length,
      errors: results.filter((x) => x.status === 'ERROR').length,
      results
    });
    writeTextAtomic(routeResultsPath, buildRouteResultsText(results));
  };
  for (const url of urls) {
    if (pastDeadline(3000)) {
      console.log('DEADLINE reached; stopping with ' + results.length + '/' + urls.length + ' completed');
      break;
    }
    const r = await runUrl(url);
    results.push(r);
    const summary = r.findings.map((f) => f.type + ':' + f.source + '->' + f.sink + ' [' + (isConfirmedFinding(f) ? ((f.execution && f.execution.status) || 'confirmed') : 'flow-only') + ']').join(' | ');
    console.log('[' + r.status + '] ' + r.host + ' ' + summary + (r.error ? ' ERR=' + r.error : ''));
    writeResults();
    await sleep(300);
  }
  writeResults();
  console.log('DONE total=' + results.length +
    ' confirmed=' + results.filter((x) => x.status === 'CONFIRMED').length +
    ' flowOnly=' + results.filter((x) => x.status === 'FLOW_ONLY').length +
    ' noFinding=' + results.filter((x) => x.status === 'NO_FINDING').length +
    ' errors=' + results.filter((x) => x.status === 'ERROR').length);
}

main().catch((e) => { console.error('AUTO-OPEN ERROR', e.stack || e.message); process.exit(1); });
