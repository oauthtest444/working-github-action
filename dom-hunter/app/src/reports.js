'use strict';

const fs = require('fs');
const path = require('path');
const { isConfirmedFinding } = require('./confirm');
const { isDirectSourceKind } = require('./sourcekinds');

function safeHost(host) {
  return String(host || 'unknown').replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 120) || 'unknown';
}

function esc(v) {
  return String(v == null ? '' : v).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').slice(0, 400);
}

function slugFor(url) {
  try {
    const u = new URL(url);
    let s = (u.pathname || '/').replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
    if (!s) s = 'root';
    if (u.hash && u.hash.length > 2) s += '-' + u.hash.slice(1, 40).replace(/[^a-zA-Z0-9._-]+/g, '-');
    return s.slice(0, 120);
  } catch (e) { return 'route'; }
}

function cleanTestUrl(raw) {
  try {
    const u = new URL(raw);
    u.searchParams.delete('__dh_canary');
    return u.href;
  } catch (e) { return raw; }
}

function reproSteps(f) {
  const steps = [];
  const ex = f.execution || null;
  if (String(f.type || '').indexOf('CSPT') === 0) {
    const method = String(f.sink || '').replace('request path: ', '').toUpperCase() || 'POST';
    const req = (f.evidence && f.evidence.value) ? f.evidence.value : '';
    steps.push('Open `' + f.route + '` in the browser.');
    steps.push('Set the `' + f.source + '` query parameter to a test value, for example `..%2f..%2fadmin`.');
    steps.push('Open DevTools > Network and reload. Look for a `' + method + '` request whose URL path contains your value.');
    if (req) steps.push('In the test run that request was `' + req + '` and the response was JSON.');
    return steps;
  }
  if (ex && ex.status === 'confirmed') {
    const ok = (ex.attempts || []).find((a) => a.confirmed && a.url);
    steps.push('Open `' + cleanTestUrl((ok && ok.url) || f.route) + '` (the payload is already in the URL).');
    steps.push('The page reads `' + f.source + '` and writes it to `' + f.sink + '`.');
    steps.push('The payload assigns `top.' + (ex.sentinel || '__dhx') + '`; the token was observed at runtime, so JavaScript executed. Replacing the payload with your own script reproduces the same path without any alert dialog.');
    return steps;
  }
  steps.push('Open `' + f.route + '`.');
  steps.push('Set `' + f.source + '` to a test value and confirm the value reaches `' + f.sink + '`.');
  steps.push('Automatic JavaScript execution was not observed; review the reason above before reporting.');
  return steps;
}

class Reports {
  constructor(cfg, log) {
    this.cfg = cfg;
    this.log = log || (() => {});
    this.cache = new Map();
  }

  isConfirmedFinding(f) { return isConfirmedFinding(f); }

  hostDir(host) { return path.join(this.cfg.reportDir, safeHost(host)); }

  ensureHost(host) {
    const dir = this.hostDir(host);
    fs.mkdirSync(path.join(dir, 'routes'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'findings'), { recursive: true });
    return dir;
  }

  state(host) {
    if (this.cache.has(host)) return this.cache.get(host);
    const file = path.join(this.ensureHost(host), '.state.json');
    let st = { counters: {} };
    try { st = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {}
    st.counters = st.counters || {};
    this.cache.set(host, { st, file });
    return this.cache.get(host);
  }

  nextId(host, prefix) {
    const s = this.state(host);
    s.st.counters[prefix] = (s.st.counters[prefix] || 0) + 1;
    fs.writeFileSync(s.file, JSON.stringify(s.st, null, 2));
    return prefix + '-' + String(s.st.counters[prefix]).padStart(3, '0');
  }

  findingId(host, sig, prefix) {
    const s = this.state(host);
    s.st.findings = s.st.findings || {};
    if (s.st.findings[sig]) return { id: s.st.findings[sig], existing: true };
    const id = this.nextId(host, prefix);
    s.st.findings[sig] = id;
    fs.writeFileSync(s.file, JSON.stringify(s.st, null, 2));
    return { id, existing: false };
  }

  writeRoute(page, findings, meta) {
    const host = (() => { try { return new URL(page.url).hostname; } catch (e) { return 'unknown'; } })();
    const dir = this.ensureHost(host);
    const confirmed = (findings || []).filter(isConfirmedFinding);
    const slug = slugFor(meta.baseUrl || page.url);
    const file = path.join(dir, 'routes', slug + '.md');
    const lines = [];
    lines.push('# Route report — ' + host);
    lines.push('');
    lines.push('- URL: ' + (meta.baseUrl || page.url));
    lines.push('- Scanned: ' + new Date().toISOString());
    lines.push('- Pass: ' + meta.pass + (meta.pass === 2 ? ' (canaries applied)' : ''));
    const srcs = Array.from(page.sources.values())
      .filter((s) => isDirectSourceKind(s.kind))
      .sort((a, b) => a.kind.localeCompare(b.kind) || a.key.localeCompare(b.key));
    lines.push('- Sources: ' + srcs.length + ' | Flows: ' + page.flows.length + ' | CSPT: ' + page.cspt.length + ' | Listeners: ' + page.listeners.length);
    lines.push('');
    lines.push('## Findings (' + confirmed.length + ')');
    lines.push('');
    if (!confirmed.length) {
      lines.push('None.');
    } else {
      lines.push('| ID | Type | Severity | Confidence | Source | Sink | Status |');
      lines.push('|---|---|---|---|---|---|---|');
      for (const f of confirmed) {
        lines.push('| ' + [f.id, esc(f.type), f.severity, f.confidence, esc(f.source), esc(f.sink), esc(f.status)].join(' | ') + ' |');
      }
    }
    lines.push('');
    lines.push('## Sources (complete runtime inventory)');
    lines.push('');
    lines.push('| Parameter | Kind | Example value | Discovered (not in URL) | Seen |');
    lines.push('|---|---|---|---|---|');
    const baseParams = new Set();
    try { new URL(meta.baseUrl || page.url).searchParams.forEach((v, k) => baseParams.add(k)); } catch (e) {}
    for (const s of srcs.slice(0, 500)) {
      const discovered = !!(meta.keys && meta.keys.has(s.key)) && !baseParams.has(s.key);
      const memo = meta.memo && meta.memo.get(s.kind + '|' + s.key);
      const example = (memo != null) ? (memo === '' ? '(absent)' : memo) : s.value;
      lines.push('| `' + esc(s.key) + '` | ' + esc(s.kind) + ' | `' + esc(String(example).slice(0, 120)) + '` | ' + (discovered ? 'yes' : '') + ' | ' + s.count + ' |');
    }
    if (!srcs.length) lines.push('| — | — | — | — | — |');
    lines.push('');
    lines.push('## Requests observed (CSPT review)');
    lines.push('');
    lines.push('| Method | URL | Note |');
    lines.push('|---|---|---|');
    const seenReq = new Set();
    for (const r of page.requests.slice(-200)) {
      const k = r.method + '|' + r.url;
      if (seenReq.has(k)) continue;
      seenReq.add(k);
      const hit = page.cspt.find((c) => c.url === r.url);
      let note = '';
      if (hit) note = /json/i.test(hit.mime || '') ? 'source in path (JSON API — CSPT)' : 'source in path (non-JSON — not CSPT)';
      lines.push('| ' + esc(r.method) + ' | `' + esc(r.url) + '` | ' + note + ' |');
    }
    if (!seenReq.size) lines.push('| — | — | — |');
    lines.push('');
    lines.push('## Message listeners');
    lines.push('');
    for (const l of page.listeners.filter((x) => x.event === 'message')) {
      lines.push('- `' + esc(l.target) + '` — origin check: ' + (String(l.handler).indexOf('origin') !== -1 ? 'present in handler source' : 'not visible in handler source'));
      lines.push('```');
      lines.push(String(l.handler || '').slice(0, 600));
      lines.push('```');
    }
    if (!page.listeners.some((x) => x.event === 'message')) lines.push('None.');
    lines.push('');

    fs.writeFileSync(file, lines.join('\n'));
    return file;
  }

  writeFinding(host, f) {
    // The report database only stores confirmed findings. Flow-only findings
    // stay in memory so the exec probe can still upgrade them later.
    if (!f || !f.id || !isConfirmedFinding(f)) return null;
    const dir = this.ensureHost(host);
    const file = path.join(dir, 'findings', f.id + '.md');
    const ex = f.execution || null;
    const confirmed = isConfirmedFinding(f);
    const lines = [];
    lines.push('# ' + f.id + ' — ' + f.type);
    lines.push('');
    lines.push('- Status: ' + (confirmed ? '**CONFIRMED**' : 'Flow observed — execution not confirmed automatically'));
    lines.push('- Route: ' + f.route);
    lines.push('- Source: `' + f.source + '` → Sink: `' + f.sink + '`');
    lines.push('- Severity: ' + f.severity + ' · confidence: ' + f.confidence);
    if (ex) lines.push('- Execution: ' + ex.status + (ex.verdict ? ' — ' + ex.verdict : ''));
    lines.push('');
    lines.push('## Steps to reproduce');
    lines.push('');
    reproSteps(f).forEach((s, i) => lines.push((i + 1) + '. ' + s));
    lines.push('');
    if (ex && ex.status === 'confirmed') {
      lines.push('## Proof');
      lines.push('');
      if (ex.payload) lines.push('- Payload: `' + String(ex.payload).replace(/`/g, '\\`') + '`');
      if (ex.token) lines.push('- Sentinel observed: `top.' + (ex.sentinel || '__dhx') + '=' + ex.token + '`');
      lines.push('- Result: JavaScript executed at runtime. No `alert` or `<script>` signature was used.');
      lines.push('');
    } else if (String(f.type || '').indexOf('CSPT') === 0) {
      lines.push('## Proof');
      lines.push('');
      lines.push('- Request: `' + f.sink + ' ' + f.evidence.value + '`');
      lines.push('- Response Content-Type: `' + f.evidence.mime + '`');
      lines.push('');
    }
    lines.push('## Note');
    lines.push('');
    lines.push(f.note || '');
    if (ex && ex.reason) lines.push('Execution probe: ' + ex.reason + '.');
    lines.push('');
    fs.writeFileSync(file, lines.join('\n'));
    return file;
  }

  writeConfirmed(host, findings, opts) {
    const dir = this.ensureHost(host);
    const file = path.join(dir, 'confirmed-findings.md');
    const confirmed = (findings || []).filter(isConfirmedFinding);
    // A fresh panel session starts with no in-memory findings. Never let that
    // erase an existing confirmed report: the files on disk are the record.
    if (!confirmed.length && !(opts && opts.force)) {
      try {
        const prev = fs.readFileSync(file, 'utf8');
        const m = /Total confirmed:\s*(\d+)/.exec(prev);
        if (m && Number(m[1]) > 0) return file;
      } catch (e) {}
    }
    const xss = confirmed.filter((f) => String(f.type).indexOf('DOM XSS') === 0).length;
    const cspt = confirmed.filter((f) => String(f.type).indexOf('CSPT') === 0).length;
    const lines = [];
    lines.push('# Confirmed findings — ' + host);
    lines.push('');
    lines.push('Generated: ' + new Date().toISOString().slice(0, 19).replace('T', ' '));
    lines.push('');
    lines.push('**Total confirmed: ' + confirmed.length + '** (XSS execution: ' + xss + ' · CSPT: ' + cspt + ')');
    lines.push('');
    if (!confirmed.length) {
      lines.push('No confirmed findings yet.');
    } else {
      lines.push('| ID | Type | Route | Source → Sink |');
      lines.push('|---|---|---|---|');
      for (const f of confirmed) {
        lines.push('| ' + [f.id, esc(f.type), esc(f.route), '`' + esc(f.source) + '` → `' + esc(f.sink) + '`'].join(' | ') + ' |');
      }
      for (const f of confirmed) {
        lines.push('');
        lines.push('## ' + f.id + ' — ' + f.type);
        lines.push('');
        reproSteps(f).forEach((s, i) => lines.push((i + 1) + '. ' + s));
        lines.push('');
        lines.push('Full report: `findings/' + f.id + '.md`');
      }
    }
    lines.push('');
    fs.writeFileSync(file, lines.join('\n'));
    return file;
  }

  writeIndex(hosts) {
    const dir = this.cfg.reportDir;
    fs.mkdirSync(dir, { recursive: true });
    const lines = ['# DOM Hunter reports', '', 'Generated: ' + new Date().toISOString(), ''];
    lines.push('| Host | Last scan | Sources | Findings |');
    lines.push('|---|---|---|---|');
    for (const h of hosts) {
      lines.push('| `' + esc(h.host) + '` | ' + new Date(h.lastScan).toISOString() + ' | ' + h.sources + ' | ' + h.findings + ' |');
    }
    fs.writeFileSync(path.join(dir, 'index.md'), lines.join('\n'));
  }
}

module.exports = { Reports, slugFor, safeHost, isConfirmedFinding };
