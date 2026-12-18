'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { WebSocketServer } = require('ws');
const {
  isBlocked,
  save: saveConfig,
  normalizeOrigin,
  normalizeParamName,
  blockedParamsFor
} = require('./config');
const { safeHost, isConfirmedFinding } = require('./reports');
const { isDirectSourceKind, isParamSourceKind } = require('./sourcekinds');
const { FindingStore } = require('./db');

function readBody(req) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (d) => { b += d; if (b.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch (e) { resolve({}); } });
  });
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(body);
}

function sendFile(res, file, type) {
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' });
    res.end(data);
  });
}

function startPanel({ cfg, collector, scanner, cdp, browserVersion, log }) {
  const staticDir = path.join(__dirname, '..', 'panel');
  const clients = new Set();
  let dirty = false;

  // Persistent vault mirrors msg-hunter: SQLite holds confirmed findings
  // across restarts; live scanner + disk reports feed it.
  let store = null;
  let storeError = '';
  try {
    const dbFile = path.join(cfg.root, 'data', 'dom-hunter.db');
    store = new FindingStore({ file: dbFile });
    const st0 = store.stats();
    log('database: ' + store.file + ' (' + st0.total + ' confirmed)');
  } catch (e) {
    storeError = e.message;
    log('database init failed: ' + e.message);
  }
  scanner.onUpdate = () => { dirty = true; };

  function reportRoot() { return path.resolve(cfg.reportDir); }

  // Resolve a client-supplied relative path and keep it inside the report dir.
  function resolveReport(file) {
    const rel = String(file || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!rel || rel.indexOf('\0') !== -1) return null;
    const root = reportRoot();
    const target = path.resolve(root, rel);
    if (target !== root && !target.startsWith(root + path.sep)) return null;
    if (!/\.md$/i.test(target)) return null;
    return target;
  }

  function fileInfo(abs, rel, readHead) {
    const info = {
      file: String(rel).replace(/\\/g, '/'),
      name: path.basename(rel, path.extname(rel)),
      size: 0,
      mtime: 0,
      title: ''
    };
    try {
      const st = fs.statSync(abs);
      info.size = st.size;
      info.mtime = st.mtimeMs;
    } catch (e) {}
    if (readHead) {
      try {
        const txt = fs.readFileSync(abs, 'utf8');
        info.title = String(txt.split('\n', 1)[0] || '').replace(/^#\s*/, '').trim().slice(0, 140);
        const m = /Total confirmed:\s*(\d+)/.exec(txt.slice(0, 800));
        if (m) info.confirmed = Number(m[1]);
        if (/^- Status:\s*\*\*CONFIRMED\*\*/m.test(txt)) info.confirmedFinding = true;
        // Finding reports carry enough metadata to rebuild results after a
        // panel restart, when the in-memory scanner has no findings yet.
        const head = txt.slice(0, 12000);
        const route = /^- Route:\s*(.+)$/m.exec(head);
        if (route) info.route = route[1].trim();
        const flow = /^- Source:\s*`([^`]*)`\s*→\s*Sink:\s*`([^`]*)`/m.exec(head);
        if (flow) { info.source = flow[1].trim(); info.sink = flow[2].trim(); }
        const sev = /^- Severity:\s*([^·\n]+?)\s*·\s*confidence:\s*(\S+)/m.exec(head);
        if (sev) { info.severity = sev[1].trim(); info.confidence = sev[2].trim(); }
        const status = /^- Status:\s*\*\*(.+?)\*\*/m.exec(head);
        if (status) info.status = status[1].trim();
        const exec = /^- Execution:\s*(.+)$/m.exec(head);
        if (exec) info.execution = exec[1].trim();
        const payload = /^- Payload:\s*(.+)$/m.exec(head);
        if (payload) info.payload = payload[1].trim().slice(0, 4000);
        if (info.title) {
          const type = /—\s*(.+)$/.exec(info.title);
          if (type) info.type = type[1].trim();
        }
      } catch (e) {}
    }
    return info;
  }

  function listReportTree() {
    const root = reportRoot();
    const out = { root: root, files: [], hosts: [], error: '' };
    let entries = [];
    try { entries = fs.readdirSync(root, { withFileTypes: true }); }
    catch (e) { out.error = e.code === 'ENOENT' ? 'report folder does not exist yet' : e.message; return out; }

    for (const ent of entries) {
      const full = path.join(root, ent.name);
      if (ent.isFile() && /\.md$/i.test(ent.name)) {
        out.files.push(fileInfo(full, ent.name, true));
        continue;
      }
      if (!ent.isDirectory()) continue;
      const host = { host: ent.name, summary: null, confirmed: null, findings: [], routes: [] };
      const summary = path.join(full, 'confirmed-findings.md');
      if (fs.existsSync(summary)) {
        host.summary = fileInfo(summary, ent.name + '/confirmed-findings.md', true);
        if (host.summary.confirmed != null) host.confirmed = host.summary.confirmed;
      }
      for (const kind of ['findings', 'routes']) {
        const dir = path.join(full, kind);
        let list = [];
        try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) {}
        for (const f of list) {
          if (!f.isFile() || !/\.md$/i.test(f.name)) continue;
          const info = fileInfo(path.join(dir, f.name), ent.name + '/' + kind + '/' + f.name, true);
          if (kind === 'findings' && !info.confirmedFinding) continue;
          host[kind].push(info);
        }
        host[kind].sort((a, b) => a.name.localeCompare(b.name));
      }
      // Count confirmed finding files directly: summaries can be stale after a panel restart.
      const confirmedOnDisk = host.findings.filter((f) => f.confirmedFinding).length;
      if (confirmedOnDisk > 0 || host.confirmed == null) host.confirmed = confirmedOnDisk;
      out.hosts.push(host);
    }
    out.hosts.sort((a, b) => b.findings.length - a.findings.length || a.host.localeCompare(b.host));
    out.files.sort((a, b) => a.name.localeCompare(b.name));
    return out;
  }

  // Deleting findings/<ID>.md also drops that finding from the live panel state.
  function syncDeletedFinding(file) {
    const rel = String(file || '').replace(/\\/g, '/');
    const m = /^([^/]+)\/findings\/([^/]+)\.md$/i.exec(rel);
    if (!m) return false;
    const host = m[1];
    const id = m[2];
    const idx = scanner.findings.findIndex((f) => f.id === id && safeHost(f.host) === host);
    if (idx < 0) return false;
    scanner.findings.splice(idx, 1);
    const hostFindings = scanner.findings.filter((f) => safeHost(f.host) === host);
    try { scanner.reports.writeConfirmed(host, hostFindings, { force: true }); } catch (e) {}
    try {
      const realHost = (scanner.findings.find((f) => safeHost(f.host) === host) || {}).host;
      if (realHost && scanner.hosts.has(realHost)) {
        const v = scanner.hosts.get(realHost);
        const confirmedCount = hostFindings.filter((f) => isConfirmedFinding(f)).length;
        scanner.hosts.set(realHost, Object.assign({}, v, { findings: confirmedCount }));
      }
      scanner.reports.writeIndex(Array.from(scanner.hosts.entries()).map(([h, v]) => Object.assign({ host: h }, v)));
    } catch (e) {}
    dirty = true;
    return true;
  }

  // Remove a deleted finding from confirmed-findings.md when live state has no copy.
  function pruneConfirmed(host, id) {
    const file = path.join(reportRoot(), host, 'confirmed-findings.md');
    let txt = '';
    try { txt = fs.readFileSync(file, 'utf8'); } catch (e) { return false; }
    const out = [];
    let skip = false;
    let removed = false;
    for (const line of txt.split(/\r?\n/)) {
      if (skip) {
        if (/^##\s+/.test(line)) skip = false;
        else continue;
      }
      if (new RegExp('^##\\s+' + id + '\\s+—').test(line)) { skip = true; removed = true; continue; }
      if (line.indexOf('| ' + id + ' |') === 0) { removed = true; continue; }
      out.push(line);
    }
    if (!removed) return false;
    let next = out.join('\n');
    const m = /\*\*Total confirmed:\s*(\d+)\*\*\s*\(XSS execution:\s*(\d+)\s*·\s*CSPT:\s*(\d+)\)/.exec(next);
    if (m) {
      let n = Math.max(0, Number(m[1]) - 1);
      let x = Number(m[2]);
      let c = Number(m[3]);
      if (/^CSPT/i.test(id)) c = Math.max(0, c - 1); else x = Math.max(0, x - 1);
      if (n === 0) {
        next = '# Confirmed findings — ' + host + '\n\nGenerated: ' +
          new Date().toISOString().slice(0, 19).replace('T', ' ') +
          '\n\n**Total confirmed: 0** (XSS execution: 0 · CSPT: 0)\n\nNo confirmed findings yet.\n';
      } else {
        next = next.replace(m[0], '**Total confirmed: ' + n + '** (XSS execution: ' + x + ' · CSPT: ' + c + ')');
      }
    }
    try { fs.writeFileSync(file, next); } catch (e) { return false; }
    return true;
  }

  function csptQualified(c) {
    const method = String(c.method || 'GET').toUpperCase();
    const mutating = method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';
    const json = /json/i.test(c.mime || '');
    const query = (c.hits || []).some((h) => String(h.kind || '') === 'query');
    return { qualified: mutating && json && query, mutating: mutating, json: json, query: query };
  }

  function isConfirmed(f) {
    return isConfirmedFinding(f);
  }

  function pageSummary(p) {
    const baseParams = new Set();
    try { new URL((p.scan && p.scan.baseUrl) || p.url).searchParams.forEach((v, k) => baseParams.add(k)); } catch (e) {}
    const scanKeys = (p.scan && p.scan.keys) ? p.scan.keys : new Map();
    const blocked = new Set(blockedParamsFor(cfg, p.url));
    const sourceBlocked = (s) => !!(s && isParamSourceKind(s.kind) && blocked.has(String(s.key)));
    const hitBlocked = (h) => !!(h && isParamSourceKind(h.kind) && blocked.has(String(h.key)));
    const visibleSources = Array.from(p.sources.values())
      .filter((s) => isDirectSourceKind(s.kind) && !sourceBlocked(s));
    const stats = (p._scanStats && p.scan && p._scanStats.baseUrl === p.scan.baseUrl) ? p._scanStats : null;
    const rawRuntime = stats ? stats.runtimeKeys : new Set(
      visibleSources.filter((s) => (s.kind === 'query' || s.kind === 'hash') && s.key !== '__dh_canary').map((s) => String(s.key))
    );
    const runtimeKeys = new Set(Array.from(rawRuntime).filter((k) => !blocked.has(String(k)) && k !== '__dh_canary'));
    const rawTested = stats ? stats.testedKeys : ((p.scan && p.scan.canaryKeys instanceof Set) ? p.scan.canaryKeys : new Set());
    const testedKeys = new Set(Array.from(rawTested).filter((k) => !blocked.has(String(k)) && k !== '__dh_canary'));
    return {
      id: p.id,
      targetId: p.targetId,
      url: p.url,
      title: p.title,
      blocked: isBlocked(cfg, p.url),
      scan: p.scan ? {
        pass: p.scan.pass,
        baseUrl: p.scan.baseUrl,
        settled: !!p.scan.settled,
        testedParams: testedKeys.size,
        runtimeParams: runtimeKeys.size,
        testedKeys: Array.from(testedKeys).sort(),
        runtimeKeys: Array.from(runtimeKeys).sort()
      } : null,
      execState: p.execState || null,
      lastScan: p.lastScan || null,
      counts: {
        sources: visibleSources.length,
        flows: p.flows.length,
        cspt: p.cspt.length,
        listeners: p.listeners.length,
        requests: p.requests.length
      },
      sources: visibleSources.slice(0, 200).map((s) => ({
        key: s.key, kind: s.kind, value: String(s.value).slice(0, 160),
        absent: !!s.absent, hidden: scanKeys.has(s.key) && !baseParams.has(s.key), count: s.count
      })),
      flows: p.flows
        .map((f) => ({
          sink: f.sink, detail: f.detail || '',
          hits: (f.hits || []).filter((h) => !hitBlocked(h)).map((h) => ({ key: h.key, taint: h.taint })),
          value: String(f.value || '').slice(0, 200),
          stack: String(f.stack || '').split('\n').slice(0, 5).join('\n'),
          url: f.url, at: f.at
        }))
        .filter((f) => f.hits.length)
        .slice(-50),
      cspt: p.cspt.map((c) => {
        const hits = (c.hits || []).filter((h) => !hitBlocked(h));
        const q = csptQualified(Object.assign({}, c, { hits }));
        return {
          method: c.method, url: c.url, via: c.via, path: c.path || '', mime: c.mime || '',
          qualified: q.qualified,
          ignoredReason: q.qualified ? '' : (!q.json ? 'non-JSON response' : (!q.mutating ? 'read-only method' : 'path segment / non-query source')),
          hits: hits.map((h) => h.key + ':' + (h.kind || '-') + ':' + h.taint + ':' + (h.marker || '-')),
          stack: c.stack || ''
        };
      }).filter((c) => c.hits.length).slice(-30),
      listeners: p.listeners.filter((l) => l.event === 'message').slice(-15).map((l) => ({
        target: l.target, handler: String(l.handler || '').slice(0, 300),
        originCheck: String(l.handler || '').indexOf('origin') !== -1
      })),
      postmsgs: p.postmsgs.slice(-10)
    };
  }

  // Disk is the source of truth for the total confirmed count: a panel restart
  // starts with an empty in-memory scanner but must still show findings that
  // were already confirmed and written. Cached briefly to avoid reading every
  // report file on each 400ms state push.
  let diskTreeCache = { at: 0, tree: null };
  let diskSummaryCache = { at: 0, value: null };
  function diskTree() {
    if (diskTreeCache.tree && Date.now() - diskTreeCache.at < 1500) return diskTreeCache.tree;
    const tree = listReportTree();
    diskTreeCache = { at: Date.now(), tree: tree };
    return tree;
  }

  function diskSummary() {
    if (diskSummaryCache.value && Date.now() - diskSummaryCache.at < 1500) return diskSummaryCache.value;
    const tree = diskTree();
    const s = { total: 0, confirmed: 0, xssConfirmed: 0, xssFlowOnly: 0, cspt: 0 };
    for (const h of tree.hosts) {
      for (const f of h.findings) {
        if (!f.confirmedFinding) continue;
        s.total++;
        s.confirmed++;
        const title = String(f.title || '');
        const isCspt = title.indexOf('CSPT') !== -1;
        const isXss = title.indexOf('DOM XSS') !== -1;
        if (isCspt) s.cspt++;
        if (isXss && !isCspt) s.xssConfirmed++;
      }
    }
    diskSummaryCache = { at: Date.now(), value: s };
    return s;
  }

  let diskFindingsCache = { at: 0, value: null };
  function diskFindings() {
    if (diskFindingsCache.value && Date.now() - diskFindingsCache.at < 1500) return diskFindingsCache.value;
    const tree = diskTree();
    const out = [];
    for (const h of tree.hosts) {
      for (const f of h.findings) {
        if (!f.route || !f.confirmedFinding) continue;
        out.push({
          id: f.name,
          type: f.type || (f.title || '').replace(/^[^—]*—\s*/, ''),
          host: h.host,
          route: f.route,
          source: f.source || '',
          sink: f.sink || '',
          severity: f.severity || 'medium',
          confidence: f.confidence || '',
          status: f.status || 'CONFIRMED',
          execution: { status: 'confirmed', verdict: f.execution || 'confirmed in report' },
          payload: f.payload || '',
          reportFile: f.file,
          at: f.mtime || 0
        });
      }
    }
    diskFindingsCache = { at: Date.now(), value: out };
    return out;
  }

  function liveStoreFindings() {
    const out = [];
    for (const f of scanner.state().findings) {
      if (!isConfirmedFinding(f)) continue;
      if (!f.reportFile && f.id && !/^pending-/.test(f.id)) {
        out.push(Object.assign({}, f, { reportFile: safeHost(f.host) + '/findings/' + f.id + '.md' }));
      } else {
        out.push(f);
      }
    }
    return out;
  }

  let lastDiskStoreSync = 0;
  function syncStoreDisk(force) {
    if (!store) return;
    const now = Date.now();
    if (!force && now - lastDiskStoreSync < 3000) return;
    lastDiskStoreSync = now;
    try { store.upsertMany(diskFindings(), { insertOnly: true }); }
    catch (e) { log('database disk sync failed: ' + e.message); }
  }

  function syncStoreLive() {
    if (!store) return;
    try { store.upsertMany(liveStoreFindings()); }
    catch (e) { log('database live sync failed: ' + e.message); }
  }

  function syncStore() {
    if (!store) return;
    syncStoreDisk(false);
    syncStoreLive();
  }

  function buildState() {
    const st = scanner.state();
    syncStore();
    let summary;
    let merged;
    if (store) {
      const s = store.stats();
      summary = { total: s.total, confirmed: s.total, xssConfirmed: s.xss, xssFlowOnly: 0, cspt: s.cspt };
      merged = store.listForResults();
      // Keep unconfirmed observations (e.g. CSPT flow-only) visible in live
      // state/results without putting them in the confirmed DB vault.
      const seenDb = new Set(merged.map((f) => [f.host || '', f.route || '', f.id || ''].join('|')));
      for (const f of st.findings) {
        if (isConfirmed(f)) continue;
        const key = [f.host || '', f.route || '', f.id || ''].join('|');
        if (!seenDb.has(key)) { seenDb.add(key); merged.push(f); }
      }
    } else {
      summary = diskSummary();
      // Fallback merge when SQLite is unavailable: live findings + disk reports.
      merged = [];
      const seen = new Set();
      const keyOf = (f) => [f.host || '', f.route || '', f.id || ''].join('|');
      for (const f of st.findings) {
        if (!isConfirmed(f)) continue;
        seen.add(keyOf(f));
        merged.push(f);
      }
      for (const f of diskFindings()) { if (!seen.has(keyOf(f))) merged.push(f); }
    }
    const sorted = merged.sort((a, b) =>
      (isConfirmed(b) ? 1 : 0) - (isConfirmed(a) ? 1 : 0) ||
      (Number(b.at) || 0) - (Number(a.at) || 0));
    return {
      now: Date.now(),
      browser: {
        connected: !cdp.closed,
        version: browserVersion ? browserVersion.Browser : '',
        port: cfg.debugPort
      },
      settings: {
        autoScan: !!cfg.autoScan,
        autoCanary: !!cfg.autoCanary,
        captureResponses: !!cfg.captureResponses
      },
      reportDir: cfg.reportDir,
      blocklist: cfg.blockedOrigins.slice(),
      blockedParams: (() => {
        const out = {};
        for (const origin of Object.keys(cfg.blockedParams || {})) {
          const list = cfg.blockedParams[origin];
          if (Array.isArray(list) && list.length) out[origin] = list.slice();
        }
        return out;
      })(),
      summary: summary,
      pages: Array.from(collector.pages.values()).map(pageSummary),
      findings: sorted.slice(0, 200),
      hosts: st.hosts
    };
  }

  function broadcast() {
    if (!clients.size) return;
    const payload = JSON.stringify({ type: 'state', state: buildState() });
    for (const ws of clients) { try { ws.send(payload); } catch (e) {} }
  }

  function markDirty() { dirty = true; }

  collector.on('page', markDirty);
  collector.on('page-closed', markDirty);
  collector.on('navigate', markDirty);
  collector.on('spa', markDirty);
  collector.on('hello', markDirty);
  collector.on('source', markDirty);
  collector.on('flow', markDirty);
  collector.on('cspt', markDirty);
  collector.on('listener', markDirty);
  collector.on('request', markDirty);
  collector.on('postmsg', markDirty);
  collector.on('load', markDirty);

  const pushTimer = setInterval(() => {
    if (!dirty) return;
    dirty = false;
    broadcast();
  }, 400);
  pushTimer.unref && pushTimer.unref();

  if (store) {
    syncStoreDisk(true);
    syncStoreLive();
  }

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://localhost');
    const p = u.pathname;

    if (req.method === 'GET' && (p === '/' || p === '/index.html')) return sendFile(res, path.join(staticDir, 'index.html'), 'text/html; charset=utf-8');
    if (req.method === 'GET' && p === '/app.js') return sendFile(res, path.join(staticDir, 'app.js'), 'application/javascript');
    if (req.method === 'GET' && p === '/style.css') return sendFile(res, path.join(staticDir, 'style.css'), 'text/css');
    if (req.method === 'GET' && p === '/api/state') return sendJson(res, 200, buildState());

    if (req.method === 'GET' && p === '/api/db/status') {
      if (!store) return sendJson(res, 503, { ok: false, error: storeError || 'database unavailable' });
      syncStore();
      return sendJson(res, 200, {
        ok: true,
        stats: store.stats(),
        hosts: store.hosts(),
        database: { file: path.basename(store.file), path: store.file },
        reportDir: cfg.reportDir
      });
    }

    if (req.method === 'GET' && p === '/api/db/findings') {
      if (!store) return sendJson(res, 503, { ok: false, error: storeError || 'database unavailable' });
      syncStore();
      const opts = {
        q: String(u.searchParams.get('q') || ''),
        host: String(u.searchParams.get('host') || ''),
        type: String(u.searchParams.get('type') || ''),
        limit: Number(u.searchParams.get('limit') || 200),
        offset: Number(u.searchParams.get('offset') || 0)
      };
      const findings = store.list(opts).map((f) => {
        const target = f.reportFile ? resolveReport(f.reportFile) : null;
        f.reportExists = !!(target && fs.existsSync(target));
        return f;
      });
      const total = store.count(opts);
      return sendJson(res, 200, {
        ok: true,
        stats: store.stats(),
        hosts: store.hosts(),
        database: { file: path.basename(store.file), path: store.file },
        total: total,
        filtered: findings.length,
        limit: Math.max(1, Math.min(1000, Number(opts.limit) || 200)),
        offset: opts.offset,
        findings: findings
      });
    }

    if (req.method === 'POST' && p === '/api/db/delete') {
      if (!store) return sendJson(res, 503, { ok: false, error: storeError || 'database unavailable' });
      const body = await readBody(req);
      const removed = store.remove(body.id);
      if (!removed) return sendJson(res, 404, { ok: false, error: 'finding not found' });
      dirty = true;
      return sendJson(res, 200, { ok: true, removed: removed, stats: store.stats() });
    }

    if (req.method === 'GET' && p === '/api/db/export') {
      if (!store) return sendJson(res, 503, { ok: false, error: storeError || 'database unavailable' });
      syncStore();
      const payload = JSON.stringify({
        exportedAt: new Date().toISOString(),
        stats: store.stats(),
        findings: store.exportAll()
      }, null, 2);
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-disposition': 'attachment; filename="dom-hunter-findings.json"',
        'cache-control': 'no-store'
      });
      return res.end(payload);
    }

    if (req.method === 'POST' && p === '/api/settings') {
      const body = await readBody(req);
      if (typeof body.autoScan === 'boolean') cfg.autoScan = body.autoScan;
      if (typeof body.autoCanary === 'boolean') cfg.autoCanary = body.autoCanary;
      if (typeof body.captureResponses === 'boolean') cfg.captureResponses = body.captureResponses;
      saveConfig(cfg);
      dirty = true;
      return sendJson(res, 200, { ok: true, settings: buildState().settings });
    }

    if (req.method === 'POST' && p === '/api/blocklist') {
      const body = await readBody(req);
      const origin = String(body.origin || '').trim();
      if (body.action === 'add' && origin) {
        if (!cfg.blockedOrigins.includes(origin)) cfg.blockedOrigins.push(origin);
        for (const page of collector.pages.values()) {
          if (isBlocked(cfg, page.url)) { page.scan = null; page._blocked = true; }
        }
      } else if (body.action === 'remove') {
        cfg.blockedOrigins = cfg.blockedOrigins.filter((x) => x !== origin);
        for (const page of collector.pages.values()) page._blocked = false;
      }
      saveConfig(cfg);
      // refresh pre-navigation hook bundles with the new blocklist
      for (const page of collector.pages.values()) {
        try { await collector.setCanary(page, page.canary || []); } catch (e) {}
      }
      dirty = true;
      return sendJson(res, 200, { ok: true, blocklist: cfg.blockedOrigins });
    }

    if (req.method === 'GET' && p === '/api/blocked-params') {
      const out = {};
      for (const origin of Object.keys(cfg.blockedParams || {})) out[origin] = (cfg.blockedParams[origin] || []).slice();
      return sendJson(res, 200, { ok: true, blockedParams: out });
    }

    if (req.method === 'POST' && p === '/api/blocked-params') {
      const body = await readBody(req);
      if (!cfg.blockedParams || typeof cfg.blockedParams !== 'object' || Array.isArray(cfg.blockedParams)) cfg.blockedParams = {};
      const action = String(body.action || 'add');
      if (action === 'clear-all') {
        cfg.blockedParams = {};
        saveConfig(cfg);
        for (const page of collector.pages.values()) collector.filterPageBlocked(page);
        try { scanner.filterBlockedState(); } catch (e) {}
        try { await collector.refreshBlockedConfig(); } catch (e) {}
        dirty = true;
        return sendJson(res, 200, { ok: true, blockedParams: {}, blocked: [] });
      }
      let originRaw = body.origin || '';
      if (!originRaw && body.pageId) {
        const page = collector.pages.get(body.pageId);
        if (page) originRaw = page.url;
      }
      const origin = normalizeOrigin(originRaw);
      if (!origin) return sendJson(res, 400, { ok: false, error: 'invalid origin' });
      if (action === 'add' || action === 'set') {
        const rawNames = [];
        if (Array.isArray(body.params)) for (const x of body.params) rawNames.push(String(x == null ? '' : x));
        else {
          const raw = body.param != null ? body.param : (body.name != null ? body.name : body.params);
          if (raw != null) rawNames.push(String(raw));
        }
        const names = [];
        for (const rawName of rawNames) {
          for (const part of rawName.split(/[,\s]+/)) {
            const name = normalizeParamName(part);
            if (name && !names.includes(name)) names.push(name);
          }
        }
        if (!names.length) return sendJson(res, 400, { ok: false, error: 'invalid parameter name' });
        if (!Array.isArray(cfg.blockedParams[origin])) cfg.blockedParams[origin] = [];
        for (const name of names) if (!cfg.blockedParams[origin].includes(name)) cfg.blockedParams[origin].push(name);
      } else if (action === 'remove') {
        const name = normalizeParamName(body.param != null ? body.param : body.name);
        if (!name) return sendJson(res, 400, { ok: false, error: 'invalid parameter name' });
        const list = Array.isArray(cfg.blockedParams[origin]) ? cfg.blockedParams[origin] : [];
        cfg.blockedParams[origin] = list.filter((x) => x !== name);
        if (!cfg.blockedParams[origin].length) delete cfg.blockedParams[origin];
      } else if (action === 'clear-origin') {
        delete cfg.blockedParams[origin];
      } else {
        return sendJson(res, 400, { ok: false, error: 'unknown action' });
      }
      saveConfig(cfg);
      for (const page of collector.pages.values()) collector.filterPageBlocked(page);
      try { scanner.filterBlockedState(); } catch (e) {}
      try { await collector.refreshBlockedConfig(); } catch (e) {}
      dirty = true;
      const out = {};
      for (const o of Object.keys(cfg.blockedParams || {})) out[o] = cfg.blockedParams[o].slice();
      return sendJson(res, 200, { ok: true, origin, blockedParams: out, blocked: blockedParamsFor(cfg, origin) });
    }

    if (req.method === 'POST' && p === '/api/rescan') {
      const body = await readBody(req);
      const page = collector.pages.get(body.pageId) || Array.from(collector.pages.values())[0];
      if (!page) return sendJson(res, 404, { ok: false, error: 'no page' });
      await scanner.rescan(page);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && p === '/api/canary') {
      const body = await readBody(req);
      const page = collector.pages.get(body.pageId) || Array.from(collector.pages.values())[0];
      if (!page) return sendJson(res, 404, { ok: false, error: 'no page' });
      const keys = scanner.collectKeys(page);
      const canary = scanner.buildCanary(page.url, keys);
      if (!canary.length) return sendJson(res, 200, { ok: false, error: 'no URL sources discovered yet on this route' });
      await collector.setCanary(page, canary);
      await collector.navigate(page, scanner.buildCanaryUrl(page.url, canary));
      return sendJson(res, 200, { ok: true, count: canary.length });
    }

    if (req.method === 'POST' && p === '/api/open-reports') {
      try { spawn('explorer.exe', [cfg.reportDir], { detached: true, stdio: 'ignore' }).unref(); } catch (e) {}
      return sendJson(res, 200, { ok: true, dir: cfg.reportDir });
    }

    if (req.method === 'GET' && p === '/api/tree') {
      return sendJson(res, 200, listReportTree());
    }

    if (req.method === 'GET' && p === '/api/file') {
      const file = u.searchParams.get('file') || '';
      const target = resolveReport(file);
      if (!target) return sendJson(res, 403, { ok: false, error: 'invalid report path' });
      return fs.readFile(target, 'utf8', (err, txt) => {
        if (err) return sendJson(res, 404, { ok: false, error: 'report not found' });
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ ok: true, file: file, text: txt }));
      });
    }

    if (req.method === 'POST' && p === '/api/clipboard') {
      const body = await readBody(req);
      const text = String(body.text == null ? '' : body.text);
      try {
        const child = spawn('clip.exe', [], { stdio: ['pipe', 'ignore', 'ignore'] });
        child.on('error', () => {});
        child.stdin.end(text);
      } catch (e) {
        return sendJson(res, 500, { ok: false, error: e.message });
      }
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && p === '/api/file/save') {
      const body = await readBody(req);
      const target = resolveReport(body.file);
      if (!target) return sendJson(res, 403, { ok: false, error: 'invalid report path' });
      try { fs.writeFileSync(target, String(body.text == null ? '' : body.text)); }
      catch (e) { return sendJson(res, 500, { ok: false, error: e.message }); }
      return sendJson(res, 200, { ok: true, file: body.file });
    }

    if (req.method === 'POST' && p === '/api/file/delete') {
      const body = await readBody(req);
      const target = resolveReport(body.file);
      if (!target) return sendJson(res, 403, { ok: false, error: 'invalid report path' });
      let st = null;
      try { st = fs.statSync(target); } catch (e) { return sendJson(res, 404, { ok: false, error: 'report not found' }); }
      if (!st.isFile()) return sendJson(res, 400, { ok: false, error: 'not a file' });
      try { fs.unlinkSync(target); }
      catch (e) { return sendJson(res, 500, { ok: false, error: e.message }); }
      const synced = syncDeletedFinding(body.file);
      const fm = /^([^/]+)\/findings\/([^/]+)\.md$/i.exec(String(body.file || '').replace(/\\/g, '/'));
      if (!synced && fm) pruneConfirmed(fm[1], fm[2]);
      let dbRemoved = 0;
      if (fm && store) {
        try { dbRemoved = store.removeByReportFile(body.file); }
        catch (e) { log('database remove failed: ' + e.message); }
      }
      dirty = true;
      return sendJson(res, 200, { ok: true, file: body.file, synced: synced, dbRemoved: dbRemoved });
    }

    if (req.method === 'GET' && p === '/api/report') {
      const file = u.searchParams.get('file') || '';
      const target = resolveReport(file);
      if (!target) return sendJson(res, 403, { ok: false });
      return fs.readFile(target, 'utf8', (err, txt) => {
        if (err) return sendJson(res, 404, { ok: false });
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(txt);
      });
    }

    res.writeHead(404); res.end('not found');
  });

  const wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', (ws) => {
    clients.add(ws);
    ws.on('close', () => clients.delete(ws));
    try { ws.send(JSON.stringify({ type: 'state', state: buildState() })); } catch (e) {}
  });

  server.listen(cfg.panelPort, '127.0.0.1', () => log('Panel listening on http://localhost:' + cfg.panelPort));

  return { server, wss, buildState, broadcast: () => { dirty = true; } };
}

module.exports = { startPanel };
