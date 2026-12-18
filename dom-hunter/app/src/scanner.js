'use strict';

const crypto = require('crypto');
const { analyze } = require('./analyzer');
const { ExecProber, candidateFor, candidateSig, sinkClass } = require('./execprobe');
const { isBlocked, isParamBlocked, blockedParamsFor } = require('./config');
const { isDirectSourceKind, isParamSourceKind } = require('./sourcekinds');
const { notifyFinding } = require('./discord');

function sha10(s) { return crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 10); }
const MAX_CANARY_ROUNDS = 10;
function isCanaryValue(v) { return /^dh[0-9a-f]{10}$/.test(String(v || '')); }
function prefixFor(type) {
  if (String(type).indexOf('CSPT') === 0) return 'CSPT';
  if (String(type).indexOf('DOM XSS') === 0) return 'DOMXSS';
  return 'FLOW';
}

class Scanner {
  constructor({ collector, cfg, reports, log, onUpdate }) {
    this.collector = collector;
    this.cfg = cfg;
    this.reports = reports;
    this.log = log || (() => {});
    this.onUpdate = onUpdate || (() => {});
    this.findings = [];
    this.hosts = new Map();
    this.settling = new Set();
    this.exec = new ExecProber({ collector, cfg, log: this.log.bind(this) });
    this.notified = new Set();

    collector.on('page', (p) => this.onPage(p));
    collector.on('navigate', (p) => this.onNavigate(p));
    collector.on('spa', (p) => this.onSpa(p));
    collector.on('nav', (p) => this.onSpa(p));
    collector.on('source', (p, ev) => this.onSource(p, ev));
    collector.on('navflow', (p, flow) => this.onNavFlow(p, flow));
    for (const evt of ['load', 'source', 'flow', 'cspt', 'listener', 'request', 'postmsg']) {
      collector.on(evt, (p) => this.touch(p));
    }
    collector.on('page-closed', (p) => { this.settling.delete(p.id); });

    this.timer = setInterval(() => this.tick(), 350);
    this.timer.unref && this.timer.unref();
  }

  touch(page) {
    if (!page) return;
    if (page.scan) page.scan.lastActivity = Date.now();
  }

  isHttp(url) { return /^https?:\/\//i.test(String(url || '')); }

  sameDoc(a, b) {
    try { const A = new URL(a); const B = new URL(b); return A.origin === B.origin && A.pathname === B.pathname; }
    catch (e) { return false; }
  }

  onSource(page, ev) {
    if (!page._memo) page._memo = new Map();
    if (!isDirectSourceKind(ev.kind)) return;
    if (isParamSourceKind(ev.kind) && ev.key && isParamBlocked(this.cfg, ev.url || page.url, ev.key)) return;
    const k = ev.kind + '|' + ev.key;
    const v = String(ev.value || '');
    const isCanary = v.length === 12 && v.slice(0, 2) === 'dh' && v.slice(2) === v.slice(2).toLowerCase() && /^[0-9a-f]+$/.test(v.slice(2));
    if (isCanary) return;
    if (page.scan && (ev.kind === 'query' || ev.kind === 'hash') && ev.key && ev.key !== '__dh_canary') {
      this.scanStats(page, page.scan.baseUrl).runtimeKeys.add(String(ev.key));
    }
    // A route/SPA may read a query or hash parameter after the first scan
    // settled (deferred app code, tab/filter state, etc.). Re-open the scan so
    // late-discovered keys still get a canary round instead of being missed.
    if (page.scan && page.scan.settled && !page.execState && !this.settling.has(page.id) &&
        this.cfg.autoScan && this.cfg.autoCanary &&
        (ev.kind === 'query' || ev.kind === 'hash') &&
        ev.key && ev.key !== '__dh_canary') {
      const scan = page.scan;
      const tested = scan.canaryKeys instanceof Set ? scan.canaryKeys : null;
      const blocked = scan.pass === 1 && this.recentlyCanaried(page, scan.baseUrl);
      const rounds = Number(scan.canaryRounds || 0);
      if (!blocked && rounds < MAX_CANARY_ROUNDS && !(tested && tested.has(String(ev.key)))) {
        scan.settled = false;
        scan.startedAt = Date.now();
        scan.lastActivity = Date.now();
      }
    }
    if (page._memo.has(k)) return;
    if (isCanary) return;
    page._memo.set(k, v);
  }

  onPage(page) {
    if (!this.isHttp(page.url)) return;
    if (isBlocked(this.cfg, page.url)) return;
    if (!this.cfg.autoScan) return;
    if (!page.scan) this.startPass(page, page.url);
  }

  onNavigate(page) {
    if (page.restoreState) {
      const rs = page.restoreState;
      if (Date.now() < rs.until && this.sameDoc(rs.url, page.url)) {
        page.restoreState = null;
        if (page.scan) { page.scan.runtimeUrl = page.url; page.scan.settled = true; }
        return;
      }
      page.restoreState = null;
    }
    if (page.execState) {
      if (page.execNavUntil && Date.now() < page.execNavUntil) return; // our probe navigation
      // A late frame event for one of our own probe navigations must not cancel
      // the probe. Probe URLs only change the query/hash of the route.
      let sameRoute = false;
      try {
        const a = new URL(page.execBase || '');
        const b = new URL(page.url);
        sameRoute = a.origin === b.origin && a.pathname === b.pathname;
      } catch (e) {}
      if (sameRoute) {
        page.execNavUntil = Date.now() + 4000;
        return;
      }
      // real navigation while probing: cancel without restoring over the user's page
      this.log('exec cancelled by navigation: ' + page.url);
      page.execState = null;
      page._execGen = (page._execGen || 0) + 1;
      return;
    }
    if (this.settling.has(page.id)) this.settling.delete(page.id);
    if (!this.isHttp(page.url)) { page.scan = null; return; }
    if (isBlocked(this.cfg, page.url)) { page.scan = null; return; }
    if (!this.cfg.autoScan) return;
    this.startPass(page, page.url);
  }

  onSpa(page) {
    if (page.execState) return;
    if (page.restoreState) {
      const rs = page.restoreState;
      if (Date.now() < rs.until && this.sameDoc(rs.url, page.url)) { page.restoreState = null; return; }
      page.restoreState = null;
    }
    if (!this.isHttp(page.url)) { page.scan = null; return; }
    if (isBlocked(this.cfg, page.url)) { page.scan = null; return; }
    if (!this.cfg.autoScan) return;
    // SPA route change: only restart if the URL actually changed
    if (page.scan && page.scan.runtimeUrl === page.url) return;
    this.startPass(page, page.url);
  }

  parseUrlKeys(url) {
    const keys = new Map();
    const add = (k, kind) => {
      const name = String(k || '');
      if (!name || name.length > 64) return;
      if (isParamBlocked(this.cfg, url, name)) return;
      if (!keys.has(name) || kind === 'query') keys.set(name, kind);
    };
    try {
      const u = new URL(url);
      u.searchParams.forEach((v, k) => add(k, 'query'));
      let h = String(u.hash || '');
      if (h.length > 1) {
        h = h.slice(1);
        if (h.charAt(0) === '!' || h.charAt(0) === '?') h = h.slice(1);
        if (h.indexOf('=') !== -1) {
          try { new URLSearchParams(h).forEach((v, k) => add(k, 'hash')); } catch (e) {}
        }
      }
    } catch (e) {}
    return keys;
  }

  startPass(page, url) {
    const pass = this.urlHasCanary(page, url) ? 2 : 1;
    const prevScan = page.scan || {};
    const prevKeys = (prevScan.keys instanceof Map) ? prevScan.keys : new Map();
    const prevCanaryKeys = (prevScan.canaryKeys instanceof Set) ? prevScan.canaryKeys : null;
    const prevRounds = Number(prevScan.canaryRounds || 0);
    if (pass === 1) { page._memo = new Map(); page._carry = null; }
    // Always strip canary-shaped values from the base URL: when attaching to
    // a tab left on an older canary URL, those markers are not in page.markers.
    let baseUrl = this.stripCanary(page, url);
    const prevBase = prevScan.baseUrl;
    if (pass === 2 && prevBase && this.sameDoc(prevBase, baseUrl)) baseUrl = prevBase;
    const keys = pass === 2 ? prevKeys : this.parseUrlKeys(baseUrl);
    this.dropBlockedKeys(keys, baseUrl);
    if (pass === 1 && page._scanStats && page._scanStats.baseUrl !== baseUrl) page._scanStats = null;
    page.scan = {
      baseUrl,
      runtimeUrl: url,
      pass,
      keys,
      startedAt: Date.now(),
      lastActivity: Date.now(),
      canaryApplied: pass === 2,
      canaryKeys: pass === 2 ? prevCanaryKeys : null,
      canaryRounds: pass === 2 ? prevRounds : 0,
      settled: false
    };
  }

  scanStats(page, baseUrl) {
    if (!page._scanStats || page._scanStats.baseUrl !== baseUrl) {
      page._scanStats = { baseUrl, testedKeys: new Set(), runtimeKeys: new Set() };
    }
    return page._scanStats;
  }

  dropBlockedKeys(keys, url) {
    if (!(keys instanceof Map)) return keys;
    const blocked = blockedParamsFor(this.cfg, url);
    if (!blocked.length) return keys;
    const set = new Set(blocked);
    for (const k of Array.from(keys.keys())) if (set.has(String(k))) keys.delete(k);
    return keys;
  }

  rememberRuntimeParams(page, scan) {
    if (!page || !scan) return;
    const stats = this.scanStats(page, scan.baseUrl);
    const blocked = new Set(blockedParamsFor(this.cfg, scan.baseUrl));
    for (const s of page.sources.values()) {
      if (!s || !s.key) continue;
      if (s.kind !== 'query' && s.kind !== 'hash') continue;
      if (String(s.key) === '__dh_canary') continue;
      if (blocked.has(String(s.key))) continue;
      stats.runtimeKeys.add(String(s.key));
    }
  }

  rememberTestedKeys(page, scan, keys) {
    if (!page || !scan || !keys) return;
    const stats = this.scanStats(page, scan.baseUrl);
    const blocked = new Set(blockedParamsFor(this.cfg, scan.baseUrl));
    const add = (k) => { const name = String(k); if (!blocked.has(name)) stats.testedKeys.add(name); };
    if (keys instanceof Map) {
      for (const k of keys.keys()) add(k);
    } else if (keys instanceof Set || Array.isArray(keys)) {
      for (const k of keys) add(k);
    }
  }

  urlHasCanary(page, url) {
    if (!page.canary || !page.canary.length) return false;
    return page.canary.every((c) => String(url).indexOf(c.marker) !== -1);
  }

  cleanParamString(qs) {
    if (!qs) return '';
    const params = new URLSearchParams(qs);
    let changed = false;
    for (const k of Array.from(new Set(params.keys()))) {
      const vals = params.getAll(k);
      const kept = vals.filter((v) => {
        if (!v) return true;
        if (k === '__dh_canary') return false;
        if (this._canaryMarkers && this._canaryMarkers.has(v)) return false;
        return !isCanaryValue(v);
      });
      if (kept.length !== vals.length) {
        changed = true;
        params.delete(k);
        for (const v of kept) params.append(k, v);
      }
    }
    return changed ? params.toString() : qs;
  }

  stripCanary(page, url) {
    try {
      this._canaryMarkers = page.markers || null;
      const u = new URL(url);
      const pathRestore = new Map();
      for (const c of page.canary || []) {
        if (c && c.kind === 'path' && c.marker && c.original != null) {
          pathRestore.set(String(c.marker), String(c.original));
        }
      }
      if (pathRestore.size) {
        const segs = u.pathname.split('/');
        let changed = false;
        for (let i = 0; i < segs.length; i++) {
          if (pathRestore.has(segs[i])) { segs[i] = pathRestore.get(segs[i]); changed = true; }
        }
        if (changed) u.pathname = segs.join('/');
      }
      const rm = [];
      u.searchParams.forEach((v, k) => {
        if (k === '__dh_canary') rm.push(k);
        else if (page.markers && page.markers.has(v)) rm.push(k);
        else if (isCanaryValue(v)) rm.push(k);
      });
      rm.forEach((k) => u.searchParams.delete(k));
      let h = String(u.hash || '');
      if (h.length > 1) {
        const body = h.slice(1);
        const qi = body.indexOf('?');
        if (qi !== -1) {
          const next = this.cleanParamString(body.slice(qi + 1));
          u.hash = '#' + body.slice(0, qi) + (next ? '?' + next : '');
        } else if (body.indexOf('=') !== -1) {
          const next = this.cleanParamString(body);
          u.hash = next ? '#' + next : '';
        } else if (isCanaryValue(body.replace(/^!/, ''))) {
          u.hash = '';
        }
      }
      return u.href;
    } catch (e) { return url; }
  }

  tick() {
    const now = Date.now();
    for (const page of this.collector.pages.values()) {
      if (page.restoreState && now > page.restoreState.until) page.restoreState = null;
      const scan = page.scan;
      if (!scan || scan.settled || this.settling.has(page.id)) continue;
      if (page.execState) continue;
      const quiet = now - scan.lastActivity;
      const sinceNav = now - (page.lastNavAt || 0);
      const age = now - scan.startedAt;
      if (quiet < 900) continue;
      if (page.inflight.size > 0 && age < 5000) continue;
      if (sinceNav < 900) continue;
      this.runSettle(page);
    }
  }

  async runSettle(page) {
    const scan = page.scan;
    if (!scan || scan.settled) return;
    scan.settled = true;
    this.settling.add(page.id);
    try {
      if (isBlocked(this.cfg, page.url)) { page.scan = null; return; }

      const keys = this.collectKeys(page);
      // Keep URL-seeded keys (query/hash) even if this run did not read them.
      if (scan.keys instanceof Map) {
        for (const [k, kind] of scan.keys) if (!keys.has(k)) keys.set(k, kind);
      }
      // Also include query/hash keys the SPA added to the current URL after the
      // previous pass (with canary markers stripped so they are not canaried).
      try {
        for (const [k, kind] of this.parseUrlKeys(this.stripCanary(page, page.url || ''))) {
          if (!keys.has(k)) keys.set(k, kind);
        }
      } catch (e) {}
      this.dropBlockedKeys(keys, scan.baseUrl);
      scan.keys = keys;
      if (scan.canaryKeys instanceof Set) {
        const blocked = new Set(blockedParamsFor(this.cfg, scan.baseUrl));
        for (const k of Array.from(scan.canaryKeys)) if (blocked.has(String(k))) scan.canaryKeys.delete(k);
      }
      if (scan.canaryKeys instanceof Set) this.rememberTestedKeys(page, scan, scan.canaryKeys);
      this.rememberRuntimeParams(page, scan);

      const initialBlocked = scan.pass === 1 && this.recentlyCanaried(page, scan.baseUrl);
      if (this.cfg.autoScan && this.cfg.autoCanary && keys.size <= 100 && !initialBlocked) {
        const rounds = Number(scan.canaryRounds || 0);
        const tested = (scan.canaryKeys instanceof Set) ? scan.canaryKeys : null;
        const newKeys = tested
          ? Array.from(keys.keys()).filter((k) => !tested.has(k))
          : Array.from(keys.keys());
        // Pass 1 performs the first canary round. Later passes are extra canary
        // rounds when an SPA adds new query/hash parameters after the initial
        // canary keyset was built (e.g. metric_region added during page load).
        // Keep round-tripping on the real route path until the page stops
        // discovering new query/hash parameters. Path parameters are never
        // canaried because modifying path segments breaks routes with 404s.
        const wantRound = keys.size > 0 && newKeys.length > 0 &&
          (scan.pass === 1 || rounds > 0);
        if (wantRound && rounds < MAX_CANARY_ROUNDS) {
          const canary = this.buildCanary(scan.baseUrl, keys);
          if (canary.length) {
            this.rememberTestedKeys(page, scan, new Set(canary.map((c) => c.key)));
            this.appendCarry(page, scan);
            const nextRound = rounds + 1;
            this.markCanaried(page, scan.baseUrl);
            page.scan = {
              baseUrl: scan.baseUrl, runtimeUrl: page.url, pass: 2, keys,
              startedAt: Date.now(), lastActivity: Date.now(), canaryApplied: true,
              canaryKeys: new Set(keys.keys()), canaryRounds: nextRound, settled: false
            };
            const extra = nextRound > 1
              ? ' #' + nextRound + ' (new: ' + newKeys.slice(0, 12).join(',') + (newKeys.length > 12 ? ',…' : '') + ')'
              : '';
            this.log('canary pass' + extra + ': ' + scan.baseUrl + ' (' + canary.length + ' params)');
            await this.collector.setCanary(page, canary);
            await this.collector.navigate(page, this.buildCanaryUrl(scan.baseUrl, canary));
            return;
          }
        }
      }

      this.finalize(page, page.scan);
      if (!page.execState && page.scan && page.scan.pass === 2 && String(page.url) !== String(page.scan.baseUrl)) {
        await this.restoreCleanUrl(page, page.scan);
      }
    } catch (e) {
      this.log('settle error: ' + e.message);
    } finally {
      this.settling.delete(page.id);
    }
  }

  collectKeys(page) {
    const keys = new Map(); // key -> kind
    const pageUrl = (page && page.url) || (page && page.scan && page.scan.baseUrl) || '';
    const add = (k, kind) => {
      if (!k) return;
      const name = String(k);
      if (name.length < 1 || name.length > 64) return;
      if (name === '__dh_canary') return;
      if (isParamBlocked(this.cfg, pageUrl, name)) return;
      if (!keys.has(name) || kind === 'query') keys.set(name, kind);
    };
    const parse = (str, kind) => {
      const q = String(str || '').replace(/^[?#]/, '');
      if (!q) return;
      for (const pair of q.split('&')) {
        if (!pair) continue;
        const i = pair.indexOf('=');
        const k = i < 0 ? pair : pair.slice(0, i);
        try { add(decodeURIComponent(k.replace(/\+/g, ' ')), kind); } catch (e) { add(k, kind); }
      }
    };
    for (const s of page.sources.values()) {
      // Add every real URL query/hash parameter, including names such as
      // "state", "name", "url" or "data" that the page reads via
      // URLSearchParams (even when absent from the URL). Only the scanner's
      // own reload marker is excluded.
      if (s.kind === 'query' || s.kind === 'hash') add(s.key, s.kind);
      else if (s.kind === 'url' && (s.key === 'search' || s.key === 'hash')) parse(s.value, s.key === 'hash' ? 'hash' : 'query');
    }
    return keys;
  }

  buildCanary(baseUrl, keys) {
    const out = [];
    for (const [key, kind] of keys) {
      if (out.length >= 100) break;
      if (kind !== 'query' && kind !== 'hash') continue;
      if (isParamBlocked(this.cfg, baseUrl, key)) continue;
      out.push({ key, kind, marker: 'dh' + sha10(baseUrl + '|' + key) });
    }
    return out;
  }

  buildCanaryUrl(baseUrl, canary) {
    try {
      const u = new URL(baseUrl);
      const hashItems = canary.filter((c) => c.kind === 'hash');
      for (const c of canary) if (c.kind === 'query') u.searchParams.set(c.key, c.marker);
      if (hashItems.length) {
        // A hash-only URL change is same-document: the page's scripts do not
        // re-run, so the markers never reach the sinks. Add a reload-forcing
        // query parameter; the collector ignores this marker in requests.
        u.searchParams.set('__dh_canary', String(Date.now() % 100000));
        let h = u.hash ? u.hash.slice(1) : '';
        if (h.indexOf('!') === 0) h = h.slice(1);
        if (h.indexOf('?') !== -1) {
          const [base, qs] = [h.slice(0, h.indexOf('?')), h.slice(h.indexOf('?') + 1)];
          const hp = new URLSearchParams(qs);
          for (const c of hashItems) hp.set(c.key, c.marker);
          u.hash = '#' + base + '?' + hp.toString();
        } else if (h.indexOf('=') !== -1 || !h) {
          const hp = new URLSearchParams(h);
          for (const c of hashItems) hp.set(c.key, c.marker);
          u.hash = '#' + hp.toString();
        }
      }
      return u.href;
    } catch (e) { return baseUrl; }
  }

  appendCarry(page, scan) {
    if (!scan) return;
    if (!page._carry || page._carry.baseUrl !== scan.baseUrl) {
      page._carry = { baseUrl: scan.baseUrl, flows: [], cspt: [] };
    }
    const carry = page._carry;
    const haveFlows = new Set((carry.flows || []).map((f) => f && f.sig));
    for (const f of page.flows || []) {
      if (!f) continue;
      if (!haveFlows.has(f.sig)) { haveFlows.add(f.sig); carry.flows.push(f); }
    }
    const haveCspt = new Set((carry.cspt || []).map((c) => c && c.sig));
    for (const c of page.cspt || []) {
      if (!c) continue;
      if (!haveCspt.has(c.sig)) { haveCspt.add(c.sig); carry.cspt.push(c); }
    }
  }

  analysisView(page, scan) {
    const carry = page._carry && scan && page._carry.baseUrl === scan.baseUrl ? page._carry : null;
    if (!carry) return page;
    const flows = (carry.flows || []).slice();
    const haveFlows = new Set(flows.map((f) => f && f.sig));
    for (const f of page.flows || []) {
      if (f && !haveFlows.has(f.sig)) { haveFlows.add(f.sig); flows.push(f); }
    }
    const cspt = (carry.cspt || []).slice();
    const haveCspt = new Set(cspt.map((c) => c && c.sig));
    for (const c of page.cspt || []) {
      if (c && !haveCspt.has(c.sig)) { haveCspt.add(c.sig); cspt.push(c); }
    }
    return { flows, cspt };
  }

  recentlyCanaried(page, baseUrl) {
    return page._canaryBase === baseUrl && page._canaryAt && Date.now() - page._canaryAt < 60000;
  }

  markCanaried(page, baseUrl) {
    page._canaryBase = baseUrl;
    page._canaryAt = Date.now();
  }

  async restoreCleanUrl(page, scan) {
    if (!page || !scan) return;
    const cleanUrl = scan.baseUrl;
    if (!this.isHttp(cleanUrl) || String(page.url) === String(cleanUrl)) return;
    page.restoreState = { url: cleanUrl, until: Date.now() + 5000 };
    try {
      await this.collector.setCanary(page, []);
      this.markCanaried(page, cleanUrl);
      await this.collector.navigate(page, cleanUrl);
    } catch (e) {
      page.restoreState = null;
      this.log('restore failed: ' + e.message);
    }
  }

  mimeFor(page, url) {
    if (!page || !page.responses) return '';
    const u = String(url || '');
    const rec = page.responses.get(u) || page.responses.get(u.split('#')[0]);
    return rec ? rec.mime : '';
  }

  ensureFindingId(f) {
    if (!f) return '';
    if (f._diskId) return f._diskId;
    const host = f.host || 'unknown';
    const r = this.reports.findingId(host, f.sigKey, prefixFor(f.type));
    f.id = r.id;
    f._diskId = r.id;
    f._isNewReport = !r.existing;
    return f.id;
  }

  notifyConfirmed(f) {
    if (!f || !f.id) return;
    const key = String(f.host || '') + '|' + String(f.id);
    if (this.notified.has(key)) return;
    this.notified.add(key);
    if (!this.cfg.discordWebhookUrl) return;
    notifyFinding(f, this.cfg, this.log).then((ok) => {
      if (ok) this.log('discord notified: ' + f.id + ' ' + f.type);
    }).catch((e) => this.log('discord notification error: ' + e.message));
  }

  addFinding(f, host) {
    f.host = host;
    const sigKey = host + '|' + f.type + '|' + f.source + '|' + f.sink;
    // Keep the identity on the raw finding too: scheduleExec/applyExec resolve
    // the canonical record by sigKey, and a deduped finding would otherwise
    // fall back to this unregistered object and be written as "undefined".
    f.sigKey = sigKey;
    const existing = this.findings.find((x) => x.sigKey === sigKey);
    if (existing) {
      existing.at = Date.now();
      existing.count++;
      return { finding: existing, added: false };
    }
    const confirmed = this.reports.isConfirmedFinding(f);
    if (confirmed) {
      this.ensureFindingId(f);
    } else {
      // Flow-only findings stay in memory so the exec probe can still upgrade
      // them. They get a real report ID only once execution is confirmed.
      f.id = 'pending-' + sha10(sigKey).slice(0, 8);
    }
    f.at = Date.now();
    f.count = 1;
    this.findings.push(f);
    if (confirmed) {
      try { this.reports.writeFinding(host, f); } catch (e) { this.log('finding write failed: ' + e.message); }
      if (f._isNewReport !== false) this.notifyConfirmed(f);
    }
    return { finding: f, added: true };
  }

  onNavFlow(page, flow) {
    if (!flow || !flow.hits || !flow.hits.length) return;
    if (!this.cfg.autoScan) return;
    const baseUrl = flow.scanBase || (page.scan && page.scan.baseUrl) || flow.route || page.url;
    if (!this.isHttp(baseUrl)) return;
    let host = 'unknown';
    try { host = new URL(baseUrl).hostname; } catch (e) { return; }

    const findings = analyze({ url: baseUrl, flows: [flow], cspt: [] }, baseUrl, this.cfg);
    if (!findings.length) return;
    const added = [];
    for (const f of findings) {
      const r = this.addFinding(f, host);
      if (r.added) added.push(r.finding);
    }
    if (!added.length) return;

    const keys = new Map();
    for (const h of flow.hits) if (h.key && !isParamBlocked(this.cfg, baseUrl, h.key)) keys.set(h.key, h.kind || 'query');
    const scan = { baseUrl, pass: 1, keys, memo: page._memo || new Map() };
    const canonFindings = findings.map((f) => this.findings.find((x) => x.sigKey === f.sigKey) || f);
    try { this.reports.writeRoute(page, canonFindings, scan); } catch (e) {}
    this.log('nav finding: ' + added.map((f) => f.id + ' ' + f.type).join('; '));
    this.onUpdate(page, added);
    if (!this.cfg.execProbe) return;

    // The navigation that produced this finding may still be in flight. Wait
    // for it to settle (or time out), then probe the original route with
    // javascript: payloads.
    const tryRun = (attempt) => {
      if (!this.isHttp(page.url)) return;
      if (page.execState) {
        if (attempt < 10) setTimeout(() => tryRun(attempt + 1), 700);
        return;
      }
      const pending = page.navPendingAt && Date.now() - page.navPendingAt < 3500;
      if (pending) {
        if (attempt < 10) setTimeout(() => tryRun(attempt + 1), 700);
        return;
      }
      this.scheduleExec(page, scan, added);
    };
    setTimeout(() => tryRun(0), 900);
  }

  finalize(page, scan) {
    if (!this.isHttp(page.url)) return;
    const host = (() => { try { return new URL(page.url).hostname; } catch (e) { return 'unknown'; } })();
    const view = this.analysisView(page, scan);
    for (const c of view.cspt || []) {
      if (!c.mime) c.mime = this.mimeFor(page, c.url);
    }
    const findings = this.cfg.autoScan ? analyze(view, scan.baseUrl, this.cfg) : [];
    const added = [];
    for (const f of findings) {
      const r = this.addFinding(f, host);
      if (r.added) added.push(r.finding);
    }
    if (this.cfg.autoScan) {
      const canonFindings = findings.map((f) => this.findings.find((x) => x.sigKey === f.sigKey) || f);
      try {
        this.reports.writeRoute(page, canonFindings, { baseUrl: scan.baseUrl, pass: scan.pass, keys: scan.keys, memo: page._memo });
      } catch (e) { this.log('route write failed: ' + e.message); }
    }
    const confirmedFindings = this.findings.filter((x) => x.host === host && this.reports.isConfirmedFinding(x));
    this.hosts.set(host, {
      lastScan: Date.now(),
      sources: page.sources.size,
      findings: confirmedFindings.length
    });
    try { this.reports.writeConfirmed(host, confirmedFindings); } catch (e) {}
    try { this.reports.writeIndex(Array.from(this.hosts.entries()).map(([h, v]) => ({ host: h, ...v }))); } catch (e) {}
    page.lastScan = { at: Date.now(), pass: scan.pass, baseUrl: scan.baseUrl, findings: confirmedFindings.length };
    if (added.length) this.log('findings: ' + added.map((f) => f.id + ' ' + f.type).join('; '));
    this.onUpdate(page, added);
    this.scheduleExec(page, scan, findings);
  }

  setExec(f, result) {
    f.execution = result;
    if (result.status === 'confirmed') {
      f.status = 'Execution CONFIRMED (99.9%) — attacker-controlled payload ran JavaScript; sentinel observed at runtime.';
      f.severity = 'high';
      f.confidence = 'high';
      // Navigation/resource sinks start as medium "open redirect" or "resource
      // injection" findings. A confirmed sentinel upgrades the finding type so
      // it is counted as XSS in the confirmed summary.
      if (String(f.type || '').indexOf('DOM XSS') !== 0) {
        const m = String(result.method || '');
        if (m.indexOf('nav') === 0) f.type = 'DOM XSS (location navigation)';
        else if (m.indexOf('url') === 0) f.type = 'DOM XSS (URL attribute)';
        else if (m.indexOf('script') === 0) f.type = 'DOM XSS (script src)';
        else f.type = 'DOM XSS';
        f.note = 'JavaScript execution was confirmed with a harmless sentinel payload.';
      }
      this.ensureFindingId(f);
    } else if (result.status === 'not-tested') {
      f.status = 'Confirmed flow — JavaScript execution not automatically testable (' + (result.reason || 'context-dependent sink') + ').';
    } else {
      f.status = 'Confirmed flow — JavaScript execution NOT observed by the payload probe (' + (result.reason || 'inconclusive') + ').';
    }
  }

  applyExec(page, f, result) {
    const canon = this.findings.find((x) => x.sigKey === f.sigKey) || f;
    this.setExec(canon, result);
    if (this.reports.isConfirmedFinding(canon)) {
      this.ensureFindingId(canon);
      try { this.reports.writeFinding(canon.host || 'unknown', canon); } catch (e) {}
      try {
        this.reports.writeConfirmed(canon.host || 'unknown', this.findings.filter((x) => x.host === canon.host));
      } catch (e) {}
      if (canon._isNewReport !== false) this.notifyConfirmed(canon);
    }
    this.onUpdate(page, [canon]);
    this.log('exec probe ' + (result.status === 'confirmed' ? 'CONFIRMED' : result.status.toUpperCase()) + ': ' + canon.source + ' -> ' + canon.sink + (result.reason ? ' (' + result.reason + ')' : ''));
  }

  scheduleExec(page, scan, findings) {
    if (!this.cfg.execProbe) return;
    if (page.execState) return;
    const xss = findings.filter((f) => {
      if (String(f.type).indexOf('DOM XSS') === 0) return true;
      const cls = sinkClass(f.sink);
      return cls === 'nav' || cls === 'url' || cls === 'script';
    });
    if (!xss.length) return;
    if (!page._execRoutes) page._execRoutes = new Set();
    if (page._execRoutes.has(scan.baseUrl)) {
      // route already probed; only refresh results that were never set
      return;
    }
    if (!page._execDone) page._execDone = new Set();

    const cands = [];
    const seen = new Set();
    for (const f of xss) {
      const canon = this.findings.find((x) => x.sigKey === f.sigKey) || f;
      const cand = candidateFor(page, f, scan);
      if (!cand) {
        this.log('exec skip (no runnable source): ' + f.source + ' -> ' + f.sink +
          ' | sources=' + Array.from(page.sources.values()).map((s) => s.kind + ':' + s.key).join(',') +
          ' | seeded=' + (scan.keys instanceof Map ? Array.from(scan.keys.entries()).map((e) => e[0] + ':' + e[1]).join(',') : 'none'));
        if (!canon.execution) {
          this.setExec(canon, {
            status: 'not-tested', verdict: 'not tested',
            reason: 'source/sink context cannot be exercised automatically', at: new Date().toISOString()
          });
        }
        continue;
      }
      const sig = candidateSig(cand, scan.baseUrl);
      if (page._execDone.has(sig) || seen.has(sig)) continue;
      seen.add(sig);
      cands.push(cand);
    }
    if (!cands.length) return;
    page._execRoutes.add(scan.baseUrl);

    const gen = (page._execGen || 0) + 1;
    page._execGen = gen;
    page.execState = 'pending';
    page.execBase = scan.baseUrl;
    const meta = { baseUrl: scan.baseUrl, pass: scan.pass, keys: scan.keys, memo: page._memo };
    const self = this;
    this.exec.run(page, scan, cands, {
      isCurrent: () => page._execGen === gen,
      update: (f, result) => self.applyExec(page, f, result)
    }).then(() => {
      for (const c of cands) page._execDone.add(candidateSig(c, scan.baseUrl));
      if (page._execGen !== gen) return;
      page.execState = null;
      page.execNavUntil = 0;
      page.execBase = null;
      const canonList = findings.map((f) => self.findings.find((x) => x.sigKey === f.sigKey) || f);
      try { self.reports.writeRoute(page, canonList, meta); } catch (e) {}
      // resettle the restored page without running the canary/exec passes again
      self.markCanaried(page, scan.baseUrl);
      self.startPass(page, page.url);
    }).catch((e) => {
      if (page._execGen === gen) { page.execState = null; page.execNavUntil = 0; page.execBase = null; }
      self.log('exec probe error: ' + e.message);
    });
  }

  filterBlockedState() {
    const keep = [];
    for (const f of this.findings) {
      if (!f) continue;
      let url = f.route || '';
      if (!url && f.host) url = 'https://' + f.host + '/';
      const keys = String(f.source || '').split(',').map((x) => x.trim()).filter(Boolean);
      if (keys.length && keys.every((k) => isParamBlocked(this.cfg, url, k))) continue;
      keep.push(f);
    }
    if (keep.length === this.findings.length) return;
    this.findings = keep;
    for (const [host, v] of Array.from(this.hosts.entries())) {
      const confirmedCount = this.findings.filter((f) => f.host === host && this.reports.isConfirmedFinding(f)).length;
      this.hosts.set(host, Object.assign({}, v, { findings: confirmedCount }));
    }
  }

  state() {
    return {
      // Include flow-only observations too; consumers filter with
      // isConfirmedFinding() for confirmed counts/vault/Discord, while run
      // results can still surface unconfirmed attack surface.
      findings: this.findings.filter(Boolean),
      hosts: Array.from(this.hosts.entries()).map(([host, v]) => ({ host, ...v }))
    };
  }

  async rescan(page) {
    if (!page) return;
    // Recover the real route/query before clearing marker metadata so clicking
    // rescan while the tab is on a canary URL does not keep the path marker as
    // the new base route.
    const cleanUrl = this.stripCanary(page, page.url);
    page._canaryAt = 0;
    page._scanStats = null;
    page.restoreState = null;
    page.canary = [];
    page.markers = new Map();
    page.flows = [];
    page.cspt = [];
    await this.collector.setCanary(page, []);
    this.startPass(page, cleanUrl);
    await this.collector.navigate(page, cleanUrl);
  }
}

module.exports = { Scanner };
