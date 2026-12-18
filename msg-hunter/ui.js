'use strict';

/*
 * msg-hunter panel + live watcher.
 *
 *   node ui.js [port]        (default 8788)
 *
 * Attaches to the browser already open on CDP localhost:9335, installs the
 * message hooks in every page, and serves the panel. The static lab server
 * stays separate (server.js, port 8001).
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { LiveHunter } = require('./live');
const { FindingStore } = require('./db');
const { load: loadConfig } = require('./config');
const { notifyFinding } = require('./discord');
const { isConfirmedFinding, findingFingerprint } = require('./finding-utils');
const { errorText } = require('./cdp-util');

// The live watcher multiplexes many per-tab CDP calls. Never let one lost
// response or rejected continue-request kill the panel and turn every
// remaining URL into an ECONNREFUSED error row.
process.on('unhandledRejection', (e) => {
  console.error('[' + new Date().toISOString() + '] msg-hunter: unhandled rejection: ' + errorText(e));
});
process.on('uncaughtException', (e) => {
  console.error('[' + new Date().toISOString() + '] msg-hunter: uncaught exception: ' + (e && e.stack || e));
});

const RESULTS = path.join(__dirname, 'results');
const LABS = path.join(__dirname, 'labs');
const REPORTS = path.join(__dirname, 'reports');
const DELETED_FILE = path.join(REPORTS, '.deleted.json');
const UI = path.join(__dirname, 'ui');
const AUTO_MARK = '<!-- msg-hunter:auto -->';

function readJson(name, fallback) {
  try {
    return JSON.parse(fs.readFileSync(path.join(RESULTS, name), 'utf8'));
  } catch (e) {
    return fallback;
  }
}

function testsPayload() {
  return {
    generatedAt: new Date().toISOString(),
    controlled: readJson('results.json', null),
    minified: readJson('minified-results.json', null)
  };
}

function send(res, code, body, type) {
  res.writeHead(code, { 'content-type': type || 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (d) => { b += d; if (b.length > 2e6) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch (e) { resolve({}); } });
  });
}

/* ---------------------------------------------------------------------------
 * Confirmed-result reports, grouped origin -> route -> report.
 *
 * Live findings are turned into Markdown reports on disk. Auto-generated
 * files carry AUTO_MARK; a panel save strips it so user edits are never
 * overwritten by the next scan. Counts in the tree come from the live state,
 * so the badge stays correct even when a report was edited.
 * ------------------------------------------------------------------------- */

function mdInline(s) {
  return '`' + String(s == null ? '' : s).replace(/`/g, "'").replace(/\s+/g, ' ').trim() + '`';
}

function displayUrl(raw) {
  try {
    const u = new URL(String(raw));
    const parts = [];
    u.searchParams.forEach((v, k) => {
      parts.push(k + '=' + (/token|jwt|key|secret|session|auth|password|code/i.test(k) ? '<redacted>' : v));
    });
    return u.origin + u.pathname + (parts.length ? '?' + parts.join('&') : '') + (u.hash || '');
  } catch (e) {
    return String(raw || '');
  }
}

function hostOf(raw) {
  try { return new URL(String(raw)).host || 'unknown'; } catch (e) { return 'unknown'; }
}

function routeKeyOf(raw) {
  try { const u = new URL(String(raw)); return u.pathname + (u.search || ''); } catch (e) { return String(raw || '/'); }
}

function safeName(s) {
  return String(s || 'unknown').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 120) || 'unknown';
}

function routeSlug(raw) {
  let base = '';
  try {
    const u = new URL(String(raw));
    const disp = displayUrl(raw);
    base = disp.slice(u.origin.length) || '/';
  } catch (e) {
    base = String(raw || '/');
  }
  const hash = crypto.createHash('sha1').update(String(raw || '')).digest('hex').slice(0, 6);
  base = base.replace(/^\/+/, '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 70);
  return (base || 'root') + '-' + hash + '.md';
}

function latestAt(findings) {
  let max = '';
  for (const f of findings || []) if (f && f.at && f.at > max) max = f.at;
  return max ? String(max) : '';
}

function confirmedKey(f) {
  if (f && f.fingerprint) return String(f.fingerprint);
  try { return findingFingerprint(f); } catch (e) {}
  return [f && f.route, f && f.source, f && f.sink, f && f.probeType, f && f.probeChannel].join('|');
}

function groupConfirmed() {
  const snap = live.snapshot();
  const seen = new Map();
  function add(f) {
    if (!f || !isConfirmedFinding(f) || !f.route) return;
    const key = confirmedKey(f);
    if (seen.has(key)) return;
    seen.set(key, f);
  }
  // Active live findings first (freshest details), then persisted SQLite rows
  // so reports/results remain visible after the scan tab is closed.
  for (const tab of snap.tabs || []) {
    for (const f of tab.findings || []) add(f);
  }
  if (store) {
    try {
      for (const f of store.listForResults()) add(f);
    } catch (e) {}
  }
  const hosts = new Map();
  for (const f of seen.values()) {
    const host = hostOf(f.route);
    let h = hosts.get(host);
    if (!h) { h = { host: host, findings: [], routes: new Map(), total: 0 }; hosts.set(host, h); }
    h.findings.push(f);
    h.total++;
    const rk = routeKeyOf(f.route);
    let r = h.routes.get(rk);
    if (!r) { r = { route: f.route, findings: [] }; h.routes.set(rk, r); }
    r.findings.push(f);
  }
  for (const h of hosts.values()) {
    h.findings.sort((a, b) => String(a.source || '').localeCompare(String(b.source || '')));
    for (const r of h.routes.values()) {
      r.findings.sort((a, b) => String(a.source || '').localeCompare(String(b.source || '')));
    }
  }
  return hosts;
}

function pocValueFor(f) {
  const sink = String((f && f.sink) || '');
  const src = String((f && f.source) || '');
  if (/^(eval|Function|setTimeout|setInterval)$/i.test(sink) || /script execution/i.test(sink)) {
    return 'window.__pwned=1;alert(document.domain)';
  }
  if (/^(window\.open|location\.)/i.test(sink)) return 'javascript:window.__pwned=1';
  if (sink.indexOf('setAttribute:on') === 0) return 'window.__pwned=1';
  if (/evalString|\.eval$|script|\.code$|\.js$|javascript/i.test(src)) {
    return 'window.__pwned=1;alert(document.domain)';
  }
  if (/\.(url|href|src|action|targetUrl|next)$/i.test(src) &&
      !/innerHTML|outerHTML|insertAdjacentHTML|document\./i.test(sink)) {
    return 'javascript:window.__pwned=1';
  }
  return '<img src=x onerror="window.__pwned=1;alert(document.domain)">';
}

// Build only the message shape the confirmed flow used. The old template
// sprayed every common sink field (evalString/eval/html/url/...); those were
// guesses, not requirements. The report now shows the exact source path.
function pocPayloadFor(f) {
  const src = String((f && f.source) || 'e.data');
  let rel = src.replace(/^e\.data\.?/, '');
  const value = pocValueFor(f);
  let type = String((f && f.probeType) || '').trim();
  if (!type && f && f.msgPreview) {
    try {
      const m = JSON.parse(f.msgPreview);
      if (m && typeof m.type === 'string') type = m.type;
    } catch (e) {}
  }
  if (!rel) return { payload: value, direct: true, fields: 'e.data' };
  if (rel === '[0]') return { payload: [value], direct: false, fields: 'e.data[0]' };
  const segs = rel.split('.').filter(Boolean);
  let payload = {};
  let cur = payload;
  for (let i = 0; i < segs.length; i++) {
    let seg = segs[i];
    let idx = null;
    const m = seg.match(/^([^\[]*)\[(\d+)\]$/);
    if (m) { seg = m[1]; idx = Number(m[2]); }
    const last = i === segs.length - 1;
    if (last) {
      if (idx === null) cur[seg] = value;
      else { cur[seg] = []; cur[seg][idx] = value; }
    } else {
      cur[seg] = idx === null ? {} : [];
      cur = cur[seg];
    }
  }
  if (type && type !== 'message' && type !== 'raw') payload = Object.assign({ type: type }, payload);
  return { payload, direct: false, fields: rel };
}

function pocCode(f) {
  const p = pocPayloadFor(f);
  const payloadJson = JSON.stringify(p.payload, null, 2);
  const handlerSrc = String((f && f.guard && f.guard.handler) || '');
  const send = (!p.direct && /JSON\s*\.\s*parse/.test(handlerSrc)) ? 'JSON.stringify(payload)' : 'payload';
  return [
    'var payload = ' + payloadJson + ';',
    '',
    '// Same-tab console replay',
    'window.postMessage(' + send + ', "*");',
    '',
    '// Real cross-window replay from an attacker page:',
    '// var target = window.open("' + displayUrl(f.route) + '");',
    '// target.postMessage(' + send + ', "*");'
  ].join('\n');
}

function renderFinding(f) {
  const g = f.guard || {};
  const type = f.probeType || 'message';
  const poc = pocPayloadFor(f);
  const guard = String(g.strength || 'none') +
    (g.evidence ? ' — ' + mdInline(String(g.evidence).slice(0, 260)) : '');
  return [
    '## ' + (f.id || 'finding') + ' — ' + (f.sink || 'sink'),
    '',
    '- Status: **CONFIRMED — probe token executed**',
    '- Route: ' + mdInline(displayUrl(f.route)),
    '- Flow: ' + mdInline(f.source || '') + ' → ' + mdInline(f.sink || ''),
    '- Message type: ' + mdInline(type),
    '- Guard: **' + guard + '**',
    '- Message origin: ' + mdInline(f.messageOrigin || 'probe'),
    '- Probe channel: ' + mdInline(f.probeChannel || 'external'),
    '- Sink argument: ' + mdInline(String(f.sinkValue || '').slice(0, 240)),
    '- Payload fields: **' + mdInline(poc.fields) + '** ' +
      (poc.direct ? '(direct message value)' : '(minimal; no unused sink-field guessing)'),
    '',
    '### Steps to reproduce',
    '',
    '1. Open the target route above in the attached browser and log in if needed.',
    '2. Open DevTools → Console in that tab.',
    '3. Send the minimal payload below. It contains only the message type and the exact `' + (f.source || 'e.data') + '` field that reached the sink.',
    '4. The flow is confirmed when `window.__pwned === 1` (or the `alert` fires) in the target origin.',
    '',
    '```js',
    pocCode(f),
    '```',
    ''
  ].join('\n');
}

function renderRouteReport(host, route) {
  const updated = latestAt(route.findings);
  const lines = [
    AUTO_MARK,
    '# postMessage report — ' + host.host,
    '',
    '- Route: ' + mdInline(displayUrl(route.route)),
    '- Status: **CONFIRMED**',
    '- Total confirmed: ' + route.findings.length,
    '- Updated: ' + (updated || new Date().toISOString()),
    ''
  ];
  for (const f of route.findings) {
    lines.push(renderFinding(f));
    lines.push('');
  }
  return lines.join('\n') + '\n';
}

function renderHostReport(host) {
  const updated = latestAt(host.findings);
  const lines = [
    AUTO_MARK,
    '# postMessage reports — ' + host.host,
    '',
    '- Total confirmed: ' + host.total,
    '- Updated: ' + (updated || new Date().toISOString()),
    '',
    '| route | confirmed | report |',
    '|---|---|---|'
  ];
  for (const r of host.routes.values()) {
    lines.push('| ' + mdInline(displayUrl(r.route)) + ' | ' + r.findings.length + ' | ' + mdInline('routes/' + routeSlug(r.route)) + ' |');
  }
  lines.push('');
  return lines.join('\n') + '\n';
}

function writeAuto(file, text) {
  try {
    const rel = path.relative(REPORTS, file).replace(/\\/g, '/');
    const hash = crypto.createHash('sha1').update(String(text)).digest('hex');
    const deleted = readDeleted();
    if (deleted[rel] === hash) return;
    if (fs.existsSync(file)) {
      const cur = fs.readFileSync(file, 'utf8');
      if (!cur.startsWith(AUTO_MARK)) return;
      if (cur === text) return;
    }
    fs.writeFileSync(file, text);
  } catch (e) {}
}

function readDeleted() {
  try {
    const j = JSON.parse(fs.readFileSync(DELETED_FILE, 'utf8'));
    return j && typeof j === 'object' ? j : {};
  } catch (e) { return {}; }
}

function writeDeleted(map) {
  try {
    fs.mkdirSync(REPORTS, { recursive: true });
    fs.writeFileSync(DELETED_FILE, JSON.stringify(map, null, 2));
  } catch (e) {}
}

let lastSync = 0;
// Remove generated host/route reports that no longer correspond to a
// confirmed finding. User-saved reports (no AUTO_MARK) are left untouched.
function pruneAutoReports(hosts) {
  const keep = new Set();
  for (const h of hosts.values()) {
    const dirName = safeName(h.host);
    keep.add(dirName + '/confirmed-findings.md');
    for (const r of h.routes.values()) {
      keep.add(dirName + '/routes/' + routeSlug(r.route));
    }
  }
  if (!fs.existsSync(REPORTS)) return;
  for (const ent of fs.readdirSync(REPORTS, { withFileTypes: true })) {
    if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
    const dirName = ent.name;
    const dir = path.join(REPORTS, dirName);
    const prune = (abs, rel) => {
      if (keep.has(rel)) return;
      try {
        if (!fs.statSync(abs).isFile()) return;
        const txt = fs.readFileSync(abs, 'utf8');
        if (!txt.startsWith(AUTO_MARK)) return;
        fs.unlinkSync(abs);
      } catch (e) {}
    };
    prune(path.join(dir, 'confirmed-findings.md'), dirName + '/confirmed-findings.md');
    const routesDir = path.join(dir, 'routes');
    if (fs.existsSync(routesDir)) {
      for (const f of fs.readdirSync(routesDir, { withFileTypes: true })) {
        if (!f.isFile() || !/\.md$/i.test(f.name)) continue;
        prune(path.join(routesDir, f.name), dirName + '/routes/' + f.name);
      }
      try { if (!fs.readdirSync(routesDir).length) fs.rmdirSync(routesDir); } catch (e) {}
    }
    try { if (!fs.readdirSync(dir).length) fs.rmdirSync(dir); } catch (e) {}
  }
}

function syncReports(force) {
  const now = Date.now();
  if (!force && now - lastSync < 2000) return;
  lastSync = now;
  try {
    const hosts = groupConfirmed();
    pruneAutoReports(hosts);
    if (!hosts.size) return;
    fs.mkdirSync(REPORTS, { recursive: true });
    for (const host of hosts.values()) {
      const dir = path.join(REPORTS, safeName(host.host));
      const routesDir = path.join(dir, 'routes');
      fs.mkdirSync(routesDir, { recursive: true });
      for (const r of host.routes.values()) {
        writeAuto(path.join(routesDir, routeSlug(r.route)), renderRouteReport(host, r));
      }
      writeAuto(path.join(dir, 'confirmed-findings.md'), renderHostReport(host));
    }
  } catch (e) {}
}

function fileInfo(abs, rel) {
  const out = {
    file: String(rel).replace(/\\/g, '/'),
    name: path.basename(rel),
    title: '', route: '', confirmed: 0, auto: false, size: 0, mtime: 0
  };
  try {
    const st = fs.statSync(abs);
    out.size = st.size;
    out.mtime = st.mtimeMs;
    const txt = fs.readFileSync(abs, 'utf8');
    out.auto = txt.startsWith(AUTO_MARK);
    const title = txt.split('\n').find((l) => /^#\s+/.test(l)) || '';
    out.title = title.replace(/^#\s+/, '').trim().slice(0, 160);
    const m = /Total confirmed:\s*(\d+)/.exec(txt);
    if (m) out.confirmed = Number(m[1]);
    const rr = /^- Route:\s*`([^`]+)`/m.exec(txt);
    if (rr) out.route = rr[1];
  } catch (e) {}
  return out;
}

function renderLabScenario(set, s) {
  const confirmed = Number(s.confirmed || 0);
  const flows = Array.isArray(s.confirmedFindings) ? s.confirmedFindings : [];
  const lines = [
    AUTO_MARK,
    '# lab scenario — ' + s.id,
    '',
    '- Scope: synthetic lab scenario (not a live target)',
    '- Lab set: ' + set.label,
    '- Status: **CONFIRMED**',
    '- Route: ' + mdInline(s.route),
    '- Confirmed executions: ' + confirmed,
    '- Distinct confirmed flows: ' + flows.length,
    '- Guard: ' + mdInline(s.guard || 'none'),
    '- Source family: ' + mdInline(s.source || ''),
    (s.types && s.types.length ? '- Message types: ' + mdInline(s.types.join(', ')) : ''),
    (s.hintKeys && s.hintKeys.length ? '- Hint keys: ' + mdInline(s.hintKeys.join(', ')) : ''),
    '- Discovered paths: ' + Number(s.discoveredPaths || 0),
    '- Updated: ' + (set.at || ''),
    '',
    '## Confirmed findings',
    ''
  ];
  if (flows.length) {
    lines.push('| source | sink | type | channel |');
    lines.push('|---|---|---|---|');
    for (const f of flows) {
      lines.push('| ' + mdInline(f.source || '') + ' | ' + mdInline(f.sink || '') + ' | ' + mdInline(f.type || 'generic') + ' | ' + mdInline(f.channel || 'external') + ' |');
    }
  } else {
    lines.push(confirmed + ' confirmed executions were recorded; per-flow details were not captured in this run.');
  }
  lines.push(
    '',
    '## Steps to reproduce',
    '',
    '1. Open the lab route above in the attached debug browser.',
    '2. Run this scenario through the same runner:',
    '',
    '```bat',
    'D:\\dom-hunter\\node\\node.exe D:\\msg-hunter\\tools\\' + set.runner + ' --only=' + s.id,
    '```',
    '',
    '3. The runner loads the page, sends discovery and targeted probes, and records PASS when execution is proven.',
    '4. In the page, `window.__mhLab.hit === true` once the sink fires; `window.__mhLab.value` holds the marker value.',
    ''
  );
  return lines.join('\n') + '\n';
}

function syncLabReports(sets) {
  for (const set of sets) {
    for (const s of set.scenarios) {
      try {
        const file = path.join(REPORTS, '.labs', set.key, safeName(s.id) + '.md');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        writeAuto(file, renderLabScenario(set, s));
      } catch (e) {}
    }
  }
}

function labSets() {
  const sets = [
    { key: 'real', label: '25 hard labs', report: 'real-report.md', results: 'real-results.json', page: '/labs/real-labs.html', runner: 'run-real-labs.js' },
    { key: 'scenarios', label: '19-scenario labs', report: 'report.md', results: 'results.json', page: '/labs/lab.html', runner: 'run-postmessage-labs.js' }
  ];
  const out = [];
  for (const def of sets) {
    if (!fs.existsSync(path.join(LABS, def.report))) continue;
    let total = 0, at = '', base = 'http://127.0.0.1:8001';
    const scenarios = [];
    try {
      const j = JSON.parse(fs.readFileSync(path.join(LABS, def.results), 'utf8'));
      at = j.at || '';
      base = String(j.base || base).replace(/\/+$/, '');
      for (const r of j.rows || []) {
        total++;
        const confirmed = Number(r.confirmed || 0);
        if (!confirmed) continue;
        scenarios.push({
          id: String(r.id || ''),
          route: base + def.page + '?s=' + encodeURIComponent(String(r.id || '')),
          confirmed: confirmed,
          source: r.source || '',
          detail: r.detail || '',
          guard: r.guard || '',
          types: Array.isArray(r.types) ? r.types : [],
          hintKeys: Array.isArray(r.hintKeys) ? r.hintKeys : [],
          discoveredPaths: Number(r.discoveredPaths || 0),
          confirmedFindings: (Array.isArray(r.confirmedFindings) ? r.confirmedFindings : []).map((f) => ({
            source: f.source || '',
            sink: f.sink || '',
            type: f.type || '',
            channel: f.channel || ''
          }))
        });
      }
    } catch (e) {}
    const set = {
      key: def.key,
      label: def.label,
      report: def.report,
      dir: 'labs',
      runner: def.runner,
      total: total,
      confirmedTotal: scenarios.reduce((n, s) => n + s.confirmed, 0),
      at: at,
      scenarios: scenarios
    };
    syncLabReports([set]);
    set.scenarios = set.scenarios.filter((s) => fs.existsSync(path.join(REPORTS, '.labs', def.key, safeName(s.id) + '.md')));
    for (const s of set.scenarios) s.file = '.labs/' + def.key + '/' + safeName(s.id) + '.md';
    set.confirmedTotal = set.scenarios.reduce((n, s) => n + s.confirmed, 0);
    if (set.scenarios.length) out.push(set);
  }
  return out;
}

function listReports() {
  const out = { root: REPORTS, hosts: [], files: [], labs: labSets(), findings: [], error: '' };
  const confirmed = groupConfirmed();
  for (const h of confirmed.values()) {
    for (const r of h.routes.values()) out.findings.push(...r.findings);
  }
  if (!fs.existsSync(REPORTS)) {
    out.error = 'reports folder does not exist yet';
    return out;
  }
  const liveHosts = new Map();
  const liveRoutes = new Map();
  for (const h of confirmed.values()) {
    const dirName = safeName(h.host);
    liveHosts.set(dirName, h);
    for (const r of h.routes.values()) {
      liveRoutes.set(dirName + '/routes/' + routeSlug(r.route), r);
    }
  }
  for (const ent of fs.readdirSync(REPORTS, { withFileTypes: true })) {
    if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
    const dirName = ent.name;
    const dir = path.join(REPORTS, dirName);
    const liveHost = liveHosts.get(dirName);
    const host = {
      host: liveHost ? liveHost.host : dirName,
      confirmed: 0,
      summary: null,
      routes: []
    };
    const summaryPath = path.join(dir, 'confirmed-findings.md');
    if (fs.existsSync(summaryPath)) {
      host.summary = fileInfo(summaryPath, dirName + '/confirmed-findings.md');
    }
    const routesDir = path.join(dir, 'routes');
    if (fs.existsSync(routesDir)) {
      for (const f of fs.readdirSync(routesDir, { withFileTypes: true })) {
        if (!f.isFile() || !/\.md$/i.test(f.name)) continue;
        const info = fileInfo(path.join(routesDir, f.name), dirName + '/routes/' + f.name);
        const liveRoute = liveRoutes.get(info.file);
        if (liveRoute) info.confirmed = liveRoute.findings.length;
        host.routes.push(info);
      }
    }
    host.routes.sort((a, b) => String(a.route || a.name).localeCompare(String(b.route || b.name)));
    if (liveHost) host.confirmed = liveHost.total;
    else host.confirmed = host.routes.reduce((n, r) => n + (r.confirmed || 0), 0);
    if (host.summary) host.summary.confirmed = host.confirmed;
    out.hosts.push(host);
  }
  out.hosts.sort((a, b) => a.host.localeCompare(b.host));
  return out;
}

function resolveReport(file) {
  const rel = String(file || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!rel || rel.indexOf('\0') !== -1) return null;
  const root = path.resolve(REPORTS);
  const target = path.resolve(root, rel);
  if (target !== root && !target.startsWith(root + path.sep)) return null;
  if (!/\.md$/i.test(target)) return null;
  return target;
}

const port = Number(process.env.MH_PANEL_PORT || process.argv[2] || 8788);
const live = new LiveHunter({ port: Number(process.env.MH_CDP_PORT || 9335) }).start();

/* ---------------------------------------------------------------------------
 * Persistent finding vault + Discord notifications.
 *
 * The live watcher is in-memory by design. Every confirmed finding is upserted
 * into SQLite; only rows that are newly inserted are sent to Discord. Existing
 * rows are touched (last seen / count) and never re-notified.
 * ------------------------------------------------------------------------- */

const cfg = loadConfig();
let store = null;
let syncPromise = null;
try { store = new FindingStore(process.env.MH_DB_PATH ? { file: process.env.MH_DB_PATH } : undefined); }
catch (e) { console.error('database init failed: ' + e.message); }

function logLine(msg) {
  console.log('[' + new Date().toISOString() + '] ' + msg);
}

function discordReady() {
  return !!(cfg.discordNotify && cfg.discordWebhookUrl);
}

async function notifyRow(row) {
  if (!store || !row) return { ok: false, detail: 'no row' };
  if (!discordReady()) {
    store.markDisabled(row.id);
    return { ok: false, skipped: true, detail: 'discord notifications disabled' };
  }
  const r = await notifyFinding(row, cfg, logLine);
  if (r.ok) {
    store.markNotified(row.id, true, '');
    logLine('discord notified: ' + row.code + ' ' + row.route);
  } else if (r.skipped) {
    store.markDisabled(row.id);
  } else {
    store.markNotified(row.id, false, r.detail || 'send failed');
  }
  return r;
}

async function runSync(opts) {
  try {
    const snap = live.snapshot();
    const confirmed = [];
    for (const tab of snap.tabs || []) {
      for (const f of tab.findings || []) {
        if (isConfirmedFinding(f)) confirmed.push(f);
      }
    }
    const result = store.upsertMany(confirmed);
    const insertedIds = new Set(result.inserted.map((r) => r.id));
    for (const row of result.inserted) {
      logLine('db: ' + row.code + ' ' + row.route + ' [' + row.source + ' -> ' + row.sink + ']');
      await notifyRow(row);
    }
    // Recover rows that were inserted but not delivered before a restart.
    if (opts && opts.retryPending) {
      for (const row of store.pending()) {
        if (insertedIds.has(row.id)) continue;
        await notifyRow(row);
      }
    }
  } catch (e) {
    logLine('database sync error: ' + e.message);
  }
}

function syncDatabase(opts) {
  if (!store) return Promise.resolve();
  if (syncPromise) {
    if (opts && opts.wait) return syncPromise.then(() => syncDatabase(opts));
    return syncPromise;
  }
  syncPromise = runSync(opts).finally(() => { syncPromise = null; });
  return syncPromise;
}

if (store) {
  const st = store.stats();
  logLine('database: ' + store.file + ' (' + st.total + ' confirmed)');
  logLine('discord: ' + (discordReady() ? 'enabled' : 'disabled') + ' (' + cfg.configPath + ')');
  setTimeout(() => syncDatabase({ retryPending: true }), 2500).unref();
  setInterval(() => syncDatabase(), 1500).unref();
}

const server = http.createServer(async (req, res) => {
  let u;
  try {
    u = new URL(req.url, 'http://127.0.0.1');
  } catch (e) {
    return send(res, 400, 'bad url');
  }

  if (u.pathname === '/' || u.pathname === '/index.html') {
    try {
      return send(res, 200, fs.readFileSync(path.join(UI, 'index.html')), 'text/html; charset=utf-8');
    } catch (e) {
      return send(res, 500, 'ui/index.html missing');
    }
  }

  if (u.pathname === '/api/live') {
    syncReports(false);
    return send(res, 200, JSON.stringify(live.snapshot()), 'application/json; charset=utf-8');
  }

  if (u.pathname === '/api/db/status') {
    if (!store) return send(res, 503, JSON.stringify({ ok: false, error: 'database unavailable' }), 'application/json; charset=utf-8');
    return send(res, 200, JSON.stringify({
      ok: true,
      stats: store.stats(),
      hosts: store.hosts(),
      discord: {
        enabled: cfg.discordNotify !== false,
        configured: !!cfg.discordWebhookUrl,
        ready: discordReady()
      },
      database: { file: path.basename(store.file), path: store.file },
      config: cfg.configPath
    }), 'application/json; charset=utf-8');
  }

  if (u.pathname === '/api/db/findings') {
    if (!store) return send(res, 503, JSON.stringify({ ok: false, error: 'database unavailable' }), 'application/json; charset=utf-8');
    const opts = {
      q: String(u.searchParams.get('q') || ''),
      host: String(u.searchParams.get('host') || ''),
      status: String(u.searchParams.get('status') || ''),
      limit: Number(u.searchParams.get('limit') || 200),
      offset: Number(u.searchParams.get('offset') || 0)
    };
    const findings = store.list(opts);
    return send(res, 200, JSON.stringify({
      ok: true,
      stats: store.stats(),
      hosts: store.hosts(),
      total: store.count(opts),
      filtered: findings.length,
      limit: opts.limit,
      offset: opts.offset,
      findings: findings,
      discord: { enabled: cfg.discordNotify !== false, configured: !!cfg.discordWebhookUrl, ready: discordReady() }
    }), 'application/json; charset=utf-8');
  }

  if (u.pathname === '/api/db/finding' && req.method === 'GET') {
    if (!store) return send(res, 503, JSON.stringify({ ok: false, error: 'database unavailable' }), 'application/json; charset=utf-8');
    const row = store.get(u.searchParams.get('id'));
    if (!row) return send(res, 404, JSON.stringify({ ok: false, error: 'finding not found' }), 'application/json; charset=utf-8');
    return send(res, 200, JSON.stringify({
      ok: true,
      finding: row,
      notifications: store.notificationHistory(row.id)
    }), 'application/json; charset=utf-8');
  }

  if (u.pathname === '/api/db/notify' && req.method === 'POST') {
    if (!store) return send(res, 503, JSON.stringify({ ok: false, error: 'database unavailable' }), 'application/json; charset=utf-8');
    const body = await readBody(req);
    const row = store.get(body.id);
    if (!row) return send(res, 404, JSON.stringify({ ok: false, error: 'finding not found' }), 'application/json; charset=utf-8');
    const fresh = store.resetNotification(row.id);
    const result = await notifyRow(fresh);
    return send(res, 200, JSON.stringify({
      ok: !!result.ok,
      skipped: !!result.skipped,
      error: result.ok ? '' : (result.detail || 'send failed'),
      finding: store.get(row.id),
      stats: store.stats()
    }), 'application/json; charset=utf-8');
  }

  if (u.pathname === '/api/db/delete' && req.method === 'POST') {
    if (!store) return send(res, 503, JSON.stringify({ ok: false, error: 'database unavailable' }), 'application/json; charset=utf-8');
    const body = await readBody(req);
    if (!store.remove(body.id)) return send(res, 404, JSON.stringify({ ok: false, error: 'finding not found' }), 'application/json; charset=utf-8');
    return send(res, 200, JSON.stringify({ ok: true, stats: store.stats() }), 'application/json; charset=utf-8');
  }

  if (u.pathname === '/api/db/clear' && req.method === 'POST') {
    if (!store) return send(res, 503, JSON.stringify({ ok: false, error: 'database unavailable' }), 'application/json; charset=utf-8');
    const body = await readBody(req);
    if (String(body.confirm || '') !== 'DELETE') {
      return send(res, 400, JSON.stringify({ ok: false, error: 'send {"confirm":"DELETE"} to clear the vault' }), 'application/json; charset=utf-8');
    }
    const removed = store.clearAll();
    return send(res, 200, JSON.stringify({ ok: true, removed: removed, stats: store.stats() }), 'application/json; charset=utf-8');
  }

  if (u.pathname === '/api/db/export') {
    if (!store) return send(res, 503, JSON.stringify({ ok: false, error: 'database unavailable' }), 'application/json; charset=utf-8');
    const payload = JSON.stringify({
      exportedAt: new Date().toISOString(),
      stats: store.stats(),
      findings: store.exportAll()
    }, null, 2);
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'content-disposition': 'attachment; filename="msg-hunter-findings.json"',
      'cache-control': 'no-store'
    });
    return res.end(payload);
  }

  if (u.pathname === '/api/live/reload' && req.method === 'POST') {
    const body = await readBody(req);
    const r = await live.reloadTab(String(body.id || ''));
    return send(res, r.ok ? 200 : 400, JSON.stringify(r), 'application/json; charset=utf-8');
  }

  if (u.pathname === '/api/live/clear' && req.method === 'POST') {
    const body = await readBody(req);
    await syncDatabase({ wait: true });
    const r = live.clearTab(String(body.id || ''));
    return send(res, r.ok ? 200 : 400, JSON.stringify(r), 'application/json; charset=utf-8');
  }

  if (u.pathname === '/api/live/probe' && req.method === 'POST') {
    const body = await readBody(req);
    const r = await live.probeTab(String(body.id || ''));
    return send(res, r.ok ? 200 : 400, JSON.stringify(r), 'application/json; charset=utf-8');
  }

  if (u.pathname === '/api/live/tabs' && req.method === 'POST') {
    try {
      const r = await live.createTab();
      return send(res, 200, JSON.stringify(r), 'application/json; charset=utf-8');
    } catch (e) {
      return send(res, 502, JSON.stringify({ ok: false, error: e && e.message || String(e) }), 'application/json; charset=utf-8');
    }
  }

  if (u.pathname === '/api/live/activate' && req.method === 'POST') {
    const body = await readBody(req);
    const r = await live.activateTab(String(body.id || ''));
    return send(res, r.ok ? 200 : 400, JSON.stringify(r), 'application/json; charset=utf-8');
  }

  if (u.pathname === '/api/live/navigate' && req.method === 'POST') {
    const body = await readBody(req);
    const r = await live.navigateTab(String(body.id || ''), String(body.url || ''));
    return send(res, r.ok ? 200 : 400, JSON.stringify(r), 'application/json; charset=utf-8');
  }

  if (u.pathname === '/api/live/close' && req.method === 'POST') {
    const body = await readBody(req);
    await syncDatabase({ wait: true });
    const r = await live.closeTab(String(body.id || ''));
    return send(res, r.ok ? 200 : 400, JSON.stringify(r), 'application/json; charset=utf-8');
  }

  if (u.pathname === '/api/results/tree') {
    syncReports(true);
    return send(res, 200, JSON.stringify(listReports()), 'application/json; charset=utf-8');
  }

  if (u.pathname === '/api/results/file' && req.method === 'GET') {
    const file = String(u.searchParams.get('file') || '');
    const target = resolveReport(file);
    if (!target) return send(res, 403, JSON.stringify({ ok: false, error: 'invalid report path' }), 'application/json; charset=utf-8');
    let txt;
    try { txt = fs.readFileSync(target, 'utf8'); }
    catch (e) { return send(res, 404, JSON.stringify({ ok: false, error: 'report not found' }), 'application/json; charset=utf-8'); }
    if (u.searchParams.get('raw') === '1') return send(res, 200, txt, 'text/plain; charset=utf-8');
    return send(res, 200, JSON.stringify({ ok: true, file: file, text: txt }), 'application/json; charset=utf-8');
  }

  if (u.pathname === '/api/results/save' && req.method === 'POST') {
    const body = await readBody(req);
    const target = resolveReport(body.file);
    if (!target) return send(res, 403, JSON.stringify({ ok: false, error: 'invalid report path' }), 'application/json; charset=utf-8');
    try {
      let text = String(body.text == null ? '' : body.text);
      // A saved file becomes user-owned: drop the auto marker so the next
      // scan does not overwrite the edit.
      text = text.replace(/^<!-- msg-hunter:auto -->\r?\n?/, '');
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, text);
      const rel = path.relative(REPORTS, target).replace(/\\/g, '/');
      const deleted = readDeleted();
      if (Object.prototype.hasOwnProperty.call(deleted, rel)) {
        delete deleted[rel];
        writeDeleted(deleted);
      }
    } catch (e) {
      return send(res, 500, JSON.stringify({ ok: false, error: e.message }), 'application/json; charset=utf-8');
    }
    return send(res, 200, JSON.stringify({ ok: true, file: body.file }), 'application/json; charset=utf-8');
  }

  if (u.pathname === '/api/results/copy' && req.method === 'POST') {
    const body = await readBody(req);
    const src = resolveReport(body.file);
    if (!src) return send(res, 403, JSON.stringify({ ok: false, error: 'invalid report path' }), 'application/json; charset=utf-8');
    if (!fs.existsSync(src)) return send(res, 404, JSON.stringify({ ok: false, error: 'report not found' }), 'application/json; charset=utf-8');
    const dir = path.dirname(src);
    const base = path.basename(src, path.extname(src));
    let target = '';
    for (let i = 1; i < 999; i++) {
      const cand = path.join(dir, base + '-copy' + (i > 1 ? String(i) : '') + '.md');
      if (!fs.existsSync(cand)) { target = cand; break; }
    }
    if (!target) return send(res, 500, JSON.stringify({ ok: false, error: 'no free copy name' }), 'application/json; charset=utf-8');
    try {
      // A duplicate is user-owned: drop the auto marker so it is never
      // mistaken for a generated report.
      const txt = fs.readFileSync(src, 'utf8').replace(/^<!-- msg-hunter:auto -->\r?\n?/, '');
      fs.writeFileSync(target, txt);
    } catch (e) { return send(res, 500, JSON.stringify({ ok: false, error: e.message }), 'application/json; charset=utf-8'); }
    const rel = path.relative(REPORTS, target).replace(/\\/g, '/');
    return send(res, 200, JSON.stringify({ ok: true, file: rel }), 'application/json; charset=utf-8');
  }

  if (u.pathname === '/api/results/delete' && req.method === 'POST') {
    const body = await readBody(req);
    const target = resolveReport(body.file);
    if (!target) return send(res, 403, JSON.stringify({ ok: false, error: 'invalid report path' }), 'application/json; charset=utf-8');
    try {
      const st = fs.statSync(target);
      if (!st.isFile()) return send(res, 400, JSON.stringify({ ok: false, error: 'not a file' }), 'application/json; charset=utf-8');
      // Remember the deleted content so the next auto-sync does not
      // immediately recreate the same report.
      const rel = path.relative(REPORTS, target).replace(/\\/g, '/');
      const txt = fs.readFileSync(target, 'utf8');
      const deleted = readDeleted();
      deleted[rel] = crypto.createHash('sha1').update(txt).digest('hex');
      writeDeleted(deleted);
      fs.unlinkSync(target);
    } catch (e) {
      return send(res, 404, JSON.stringify({ ok: false, error: 'report not found' }), 'application/json; charset=utf-8');
    }
    return send(res, 200, JSON.stringify({ ok: true, file: body.file }), 'application/json; charset=utf-8');
  }

  if (u.pathname === '/api/results/clipboard' && req.method === 'POST') {
    const body = await readBody(req);
    const text = String(body.text == null ? '' : body.text);
    try {
      const cmd = process.platform === 'win32' ? 'clip.exe' : 'xclip';
      const args = process.platform === 'win32' ? [] : ['-selection', 'clipboard'];
      const child = spawn(cmd, args, { stdio: ['pipe', 'ignore', 'ignore'] });
      child.on('error', () => {});
      child.stdin.end(text);
    } catch (e) {
      return send(res, 500, JSON.stringify({ ok: false, error: e.message }), 'application/json; charset=utf-8');
    }
    return send(res, 200, JSON.stringify({ ok: true }), 'application/json; charset=utf-8');
  }

  if (u.pathname === '/api/data') {
    return send(res, 200, JSON.stringify(testsPayload()), 'application/json; charset=utf-8');
  }

  if (u.pathname === '/api/report') {
    const name = String(u.searchParams.get('name') || '');
    if (!/^[A-Za-z0-9._-]+\.md$/.test(name)) return send(res, 400, 'bad report name');
    const base = u.searchParams.get('dir') === 'labs' ? LABS : RESULTS;
    try {
      return send(res, 200, fs.readFileSync(path.join(base, name), 'utf8'), 'text/plain; charset=utf-8');
    } catch (e) {
      return send(res, 404, 'report not found');
    }
  }

  send(res, 404, 'not found');
});

server.listen(port, '127.0.0.1', () => {
  console.log('msg-hunter panel on http://127.0.0.1:' + port + '/');
  console.log('live watcher: CDP localhost:' + live.port + (live.cdp.ok ? ' (connected)' : ' (waiting for browser)'));
});

process.on('SIGINT', () => {
  try { live.stop(); } catch (e) {}
  try { if (store) store.close(); } catch (e) {}
  process.exit(0);
});
