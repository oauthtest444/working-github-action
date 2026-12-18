'use strict';

const { EventEmitter } = require('events');
const hooks = require('./hooks');
const { isDirectSourceKind, isParamSourceKind } = require('./sourcekinds');
const { isParamBlocked, blockedParamsFor } = require('./config');
const { loadHeaderFile, mergeRequestHeaders } = require('./authheaders');

function isBlockedParamKey(cfg, url, kind, key) {
  return isParamSourceKind(kind) && isParamBlocked(cfg, url, key);
}

class Collector extends EventEmitter {
  constructor({ cdp, cfg, log }) {
    super();
    this.cdp = cdp;
    this.cfg = cfg;
    this.log = log || (() => {});
    this.sessions = new Map();   // sessionId -> {targetId, type, url, root, parent}
    this.scripts = new Map();    // root sessionId -> {identifier, src}
    this.pages = new Map();      // root sessionId -> page state
    try {
      this.authHeaders = loadHeaderFile(cfg.authHeadersFile);
    } catch (e) {
      this.authHeaders = [];
      this.log('auth headers load failed: ' + e.message);
    }
    if (this.authHeaders.length) {
      this.log('auth headers loaded: ' + this.authHeaders.map((h) => h.name).join(', '));
    }
    cdp.on((msg) => this.onMessage(msg));
  }

  async start() {
    await this.cdp.send('Target.setDiscoverTargets', { discover: true });
    await this.cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    try {
      const { targetInfos } = await this.cdp.send('Target.getTargets');
      const attached = new Set(Array.from(this.sessions.values()).map((s) => s.targetId));
      for (const t of targetInfos || []) {
        if (t.type !== 'page' || attached.has(t.targetId)) continue;
        try { await this.cdp.send('Target.attachToTarget', { targetId: t.targetId, flatten: true }); } catch (e) {}
      }
    } catch (e) {}
  }

  rootOf(sessionId) {
    const s = this.sessions.get(sessionId);
    if (!s) return sessionId;
    return s.root || sessionId;
  }

  pageOf(sessionId) { return this.pages.get(this.rootOf(sessionId)); }

  async onMessage(msg) {
    try {
      switch (msg.method) {
        case 'Target.attachedToTarget': return await this.onAttached(msg);
        case 'Target.detachedFromTarget': return this.onDetached(msg);
        case 'Target.targetInfoChanged': return this.onTargetInfo(msg);
        case 'Runtime.bindingCalled': return this.onBinding(msg);
        case 'Page.frameNavigated': return this.onFrameNavigated(msg);
        case 'Page.navigatedWithinDocument': return this.onSpaNav(msg);
        case 'Page.frameScheduledNavigation': return this.onScheduledNav(msg);
        case 'Page.loadEventFired': { const p = this.pageOf(msg.sessionId); if (p) this.emit('load', p); return; }
        case 'Network.requestWillBeSent': return this.onRequest(msg);
        case 'Network.responseReceived': return this.onResponse(msg);
        case 'Fetch.requestPaused': return await this.onRequestPaused(msg);
        case 'Log.entryAdded': return this.onLog(msg);
        case 'Page.javascriptDialogOpening': {
          // Never let alert/confirm/prompt block script execution or CDP evaluate.
          try { this.cdp.send('Page.handleJavaScriptDialog', { accept: false }, msg.sessionId).catch(() => {}); } catch (e) {}
          return;
        }
        case 'Network.loadingFinished':
        case 'Network.loadingFailed': {
          const p = this.pageOf(msg.sessionId);
          if (p && msg.params && msg.params.requestId) p.inflight.delete(msg.params.requestId);
          return;
        }
        case '__closed': return this.emit('closed');
        default: return;
      }
    } catch (e) {
      this.log('collector error: ' + e.message);
    }
  }

  async onAttached(msg) {
    const p = msg.params || {};
    const info = p.targetInfo || {};
    const sid = p.sessionId;
    const parent = msg.sessionId || null;
    const parentRec = parent ? this.sessions.get(parent) : null;
    const root = parentRec ? (parentRec.root || parent) : sid;

    const rec = { targetId: info.targetId, type: info.type, url: info.url || '', root, parent };
    this.sessions.set(sid, rec);

    if (info.type === 'page') {
      if (!this.pages.has(sid)) {
        const page = {
          id: sid,
          targetId: info.targetId,
          url: info.url || 'about:blank',
          title: '',
          createdAt: Date.now(),
          sources: new Map(),
          flows: [],
          listeners: [],
          requests: [],
          cspt: [],
          postmsgs: [],
          responses: new Map(),
          inflight: new Set(),
          navCount: 0,
          lastNavAt: 0,
          lastLoadAt: 0,
          canary: [],
          markers: new Map(),
          execState: null,
          execNavUntil: 0,
          cspEvents: [],
          driverNavUrl: '',
          driverNavUntil: 0,
          navPendingAt: 0,
          navPendingUrl: '',
          scan: null
        };
        this.pages.set(sid, page);
        this.emit('page', page);
      }
    }

    try { await this.cdp.send('Runtime.enable', {}, sid); } catch (e) {}
    try { await this.cdp.send('Log.enable', {}, sid); } catch (e) {}
    try { await this.cdp.send('Runtime.addBinding', { name: '__dh_send' }, sid); } catch (e) {}

    if (info.type === 'page' || info.type === 'iframe') {
      try { await this.cdp.send('Page.enable', {}, sid); } catch (e) {}
      try { await this.cdp.send('Network.enable', { maxPostDataSize: 65536 }, sid); } catch (e) {}
      if (this.authHeaders.length) {
        try {
          await this.cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }, sid);
        } catch (e) { this.log('auth Fetch.enable failed (' + info.type + '): ' + e.message); }
      }
      try {
        const src = hooks.build(this.hookCfg(root));
        const r = await this.cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: src, runImmediately: true }, sid);
        if (info.type === 'page') this.scripts.set(root, { identifier: r.identifier, src });
        else this.scripts.set(sid, { identifier: r.identifier, src });
      } catch (e) { this.log('inject failed (' + info.type + '): ' + e.message); }
    } else {
      // workers / service workers: no Page domain
      try {
        const src = hooks.build(this.hookCfg(root));
        await this.cdp.send('Runtime.evaluate', { expression: src, awaitPromise: false }, sid);
        this.scripts.set(sid, { identifier: null, src });
      } catch (e) { this.log('worker inject failed: ' + e.message); }
    }

    try { await this.cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sid); } catch (e) {}
    try { await this.cdp.send('Runtime.runIfWaitingForDebugger', {}, sid); } catch (e) {}
  }

  async onRequestPaused(msg) {
    const p = msg.params || {};
    if (!p.requestId) return;
    const headers = mergeRequestHeaders((p.request && p.request.headers) || {}, this.authHeaders);
    try {
      await this.cdp.send('Fetch.continueRequest', { requestId: p.requestId, headers }, msg.sessionId);
    } catch (e) {
      try { await this.cdp.send('Fetch.continueRequest', { requestId: p.requestId }, msg.sessionId); } catch (e2) {}
    }
  }

  onDetached(msg) {
    const sid = (msg.params || {}).sessionId;
    this.sessions.delete(sid);
    this.scripts.delete(sid);
    if (this.pages.has(sid)) {
      const page = this.pages.get(sid);
      this.pages.delete(sid);
      this.emit('page-closed', page);
    }
  }

  onTargetInfo(msg) {
    const info = (msg.params || {}).targetInfo || {};
    const p = this.pageOf(msg.sessionId);
    // Only the page's own session may set the page URL; iframe targets
    // (e.g. about:srcdoc) must never overwrite it.
    if (p && msg.sessionId === p.id && info.url && !/^about:/i.test(info.url) && p.url !== info.url) {
      p.url = info.url;
    }
    const rec = this.sessions.get(msg.sessionId);
    if (rec) rec.url = info.url || rec.url;
  }

  onBinding(msg) {
    const params = msg.params || {};
    if (params.name !== '__dh_send') return;
    const page = this.pageOf(msg.sessionId);
    if (!page) return;
    let data;
    try { data = JSON.parse(params.payload); } catch (e) { return; }
    this.handleEvent(page, data);
  }

  handleEvent(page, ev) {
    switch (ev.type) {
      case 'hello': {
        if (ev.top === false) return; // subframe hello, not the page URL
        page.url = ev.url || page.url;
        page.title = ev.title || page.title;
        this.emit('hello', page);
        return;
      }
      case 'source': {
        // Only directly user-controlled source kinds are collected/shown/tested.
        if (!isDirectSourceKind(ev.kind)) return;
        if (isBlockedParamKey(this.cfg, ev.url || page.url, ev.kind, ev.key)) return;
        const k = ev.kind + '|' + ev.key;
        const prev = page.sources.get(k);
        if (prev) {
          prev.count++;
          prev.lastUrl = ev.url;
          if (ev.value && ev.value.length > prev.value.length) prev.value = ev.value;
          if (ev.absent) prev.absent = true;
        } else {
          page.sources.set(k, {
            kind: ev.kind, key: ev.key, value: ev.value || '',
            stack: ev.stack || '', firstUrl: ev.url, lastUrl: ev.url,
            absent: !!ev.absent, count: 1, via: ev.via || ''
          });
        }
        this.emit('source', page, ev);
        return;
      }
      case 'flow': {
        // Only direct user-controlled sources (query/hash/path/url/postmessage)
        // are tested. Cookie/storage/window.name/referrer/router/response are
        // self-controlled values and must not produce findings or probes.
        let hits = (ev.hits || []).filter((h) => isDirectSourceKind(h.kind) && !isBlockedParamKey(this.cfg, ev.url || page.url, h.kind, h.key));
        if (!hits.length) return;
        const sig = 'F|' + (ev.sink || '') + '|' + hits.map((h) => h.key).join(',') + '|' + String(ev.stack || '').split('\n')[0];
        if (page.flows.some((f) => f.sig === sig)) return;
        const flow = {
          sig, sink: ev.sink, detail: ev.detail || '', value: ev.value || '',
          hits, stack: ev.stack || '', url: ev.url, at: Date.now()
        };
        page.flows.push(flow);
        if (page.flows.length > 500) page.flows.shift();
        this.emit('flow', page, flow);
        return;
      }
      case 'listener': {
        const sig = 'L|' + ev.event + '|' + String(ev.handler || '').slice(0, 160) + '|' + String(ev.stack || '').split('\n')[0];
        if (page.listeners.some((l) => l.sig === sig)) return;
        const rec = { sig, event: ev.event, handler: ev.handler || '', target: ev.target || '', stack: ev.stack || '', url: ev.url, at: Date.now() };
        page.listeners.push(rec);
        if (page.listeners.length > 300) page.listeners.shift();
        this.emit('listener', page, rec);
        return;
      }
      case 'request': {
        const sig = 'R|' + ev.method + '|' + ev.url;
        if (page.requests.some((r) => r.sig === sig)) return;
        const rec = { sig, via: ev.via, method: ev.method, url: ev.url, body: ev.body || '', url2: ev.url, at: Date.now() };
        page.requests.push(rec);
        if (page.requests.length > 400) page.requests.shift();
        this.emit('request', page, rec);
        return;
      }
      case 'cspt': {
        const hits = (ev.hits || []).filter((h) => isDirectSourceKind(h.kind) && !isBlockedParamKey(this.cfg, page.url, h.kind, h.key));
        if (!hits.length) return;
        const sig = 'C|' + ev.method + '|' + ev.url;
        if (page.cspt.some((c) => c.sig === sig)) return;
        const rec = { sig, via: ev.via, method: ev.method, url: ev.url, path: ev.path || '', hits, stack: ev.stack || '', at: Date.now() };
        page.cspt.push(rec);
        this.emit('cspt', page, rec);
        return;
      }
      case 'postmsg-in': {
        page.postmsgs.push({ origin: ev.origin, preview: ev.preview, len: ev.len, stack: ev.stack, url: ev.url, at: Date.now() });
        if (page.postmsgs.length > 100) page.postmsgs.shift();
        this.emit('postmsg', page, ev);
        return;
      }
      case 'nav': {
        if (ev.top === false) return; // subframe router change, not the page URL
        if (ev.url && page.url !== ev.url) {
          page.url = ev.url;
          page.lastNavAt = Date.now();
          this.emit('spa', page);
        }
        return;
      }
      default: return;
    }
  }

  onFrameNavigated(msg) {
    const frame = (msg.params || {}).frame || {};
    if (frame.parentId) return;
    const page = this.pageOf(msg.sessionId);
    if (!page) return;
    if (msg.sessionId !== page.id) return;
    page.mainFrameId = frame.id || page.mainFrameId;
    page.navPendingAt = 0;
    page.navPendingUrl = '';
    let furl = frame.url || '';
    if (frame.urlFragment) furl += (frame.urlFragment.charAt(0) === '#' ? frame.urlFragment : '#' + frame.urlFragment);
    if (/^about:/i.test(furl) && !/^about:/i.test(page.url)) return;
    page.url = furl || page.url;
    page.navCount++;
    page.lastNavAt = Date.now();
    page.inflight.clear();
    // fresh route: reset per-route collections (findings are kept in the scanner)
    page.sources.clear();
    page.flows.length = 0;
    page.cspt.length = 0;
    page.listeners.length = 0;
    page.requests.length = 0;
    page.postmsgs.length = 0;
    this.emit('navigate', page);
  }

  onSpaNav(msg) {
    const page = this.pageOf(msg.sessionId);
    if (!page) return;
    const p = msg.params || {};
    const url = p.url;
    if (!url) return;
    if (p.frameId) {
      const mf = page.mainFrameId || page.targetId;
      if (mf && p.frameId !== mf) return;
    }
    if (/^about:/i.test(url)) return;
    page.url = url;
    page.lastNavAt = Date.now();
    page.navPendingAt = 0;
    page.navPendingUrl = '';
    this.emit('spa', page);
  }

  /* location.href / assign / replace are Chromium LegacyUnforgeable accessors:
     they are own, non-configurable properties of each Location instance, so
     page-world hooks can never wrap them. The CDP Page.frameScheduledNavigation
     event fires for these renderer-initiated navigations (including
     javascript: URLs) and carries the destination URL, which is enough to
     match it against the taint registry. */

  navDecodeForms(url) {
    const out = [String(url || '')];
    let cur = out[0];
    for (let i = 0; i < 2; i++) {
      try {
        const d = decodeURIComponent(cur);
        if (d === cur) break;
        out.push(d);
        cur = d;
      } catch (e) { break; }
    }
    return out;
  }

  navTaintHits(page, url) {
    const forms = this.navDecodeForms(url);
    const rank = { 'driver-marker': 3, 'nav-match': 2 };
    const best = new Map();
    const add = (hit) => {
      const cur = best.get(hit.key);
      if (!cur || (rank[hit.taint] || 0) > (rank[cur.taint] || 0)) best.set(hit.key, hit);
    };
    page.markers.forEach((info, marker) => {
      if (!marker || !isDirectSourceKind(info.kind)) return;
      if (isBlockedParamKey(this.cfg, page.url, info.kind, info.key)) return;
      if (forms.some((f) => f.indexOf(marker) !== -1)) {
        add({ key: info.key, marker, taint: 'driver-marker', kind: info.kind || '' });
      }
    });
    page.sources.forEach((s) => {
      if (!s || !isDirectSourceKind(s.kind) || s.kind === 'url') return; // direct URL params only; whole-URL values are not a specific param
      if (isBlockedParamKey(this.cfg, page.url, s.kind, s.key)) return;
      const v = String(s.value || '');
      if (v.length < 4) return;
      if (forms.some((f) => f.indexOf(v) !== -1)) {
        add({ key: s.key, marker: null, taint: 'nav-match', kind: s.kind || '', stack: s.stack || '' });
      }
    });
    return Array.from(best.values());
  }

  // The document that owns the current sources. page.scan.baseUrl survives
  // probe restores and can point at the route we navigated back to, so only
  // trust it while it still names the committed document.
  docUrl(page) {
    const u = String(page.url || '');
    const s = page.scan && page.scan.baseUrl ? String(page.scan.baseUrl) : '';
    if (!s) return u;
    try {
      const A = new URL(s);
      const B = new URL(u);
      if (A.origin === B.origin && A.pathname === B.pathname) return s;
    } catch (e) {}
    return u;
  }

  onScheduledNav(msg) {
    const page = this.pageOf(msg.sessionId);
    if (!page) return;
    const p = msg.params || {};
    const url = String(p.url || '');
    const reason = String(p.reason || '');
    if (!url) return;
    if (reason !== 'scriptInitiated' && reason !== 'anchorClick' &&
        reason.indexOf('formSubmission') !== 0) return;

    // Do not mistake our own CDP Page.navigate for a page-initiated sink.
    if (page.driverNavUntil && Date.now() < page.driverNavUntil && page.driverNavUrl === url) return;

    // Fragment-only changes are SPA routing, not a location.href sink.
    try {
      const a = new URL(url);
      const b = new URL(page.url);
      if (a.origin === b.origin && a.pathname === b.pathname && a.search === b.search) return;
    } catch (e) {}

    const isJs = /^[\u0000-\u0020]*javascript:/i.test(url);
    if (!isJs) {
      page.navPendingAt = Date.now();
      page.navPendingUrl = url;
    }

    const hits = this.navTaintHits(page, url);
    if (!hits.length) return;

    const sink = reason === 'anchorClick'
      ? 'anchor.href'
      : (reason.indexOf('formSubmission') === 0 ? 'form.action' : 'location.href');

    // The anchor/form property setter is already hooked in the page world; skip
    // the duplicate CDP record when that flow exists. Location setters are not
    // wrappable, so location.href only ever comes from this path.
    const dup = page.flows.some((f) => f && f.sink === sink && String(f.value || '') === url);
    if (dup) return;

    const sig = 'N|' + sink + '|' + reason + '|' + hits.map((h) => h.key).join(',') + '|' + url.slice(0, 200);
    if (page.flows.some((f) => f && f.sig === sig)) return;

    const flow = {
      sig,
      sink,
      detail: 'navigation:' + reason,
      value: url.slice(0, 400),
      hits,
      stack: (hits.find((h) => h.stack) || {}).stack || '',
      url: page.url,
      at: Date.now()
    };
    page.flows.push(flow);
    if (page.flows.length > 500) page.flows.shift();
    this.emit('flow', page, flow);

    // A javascript: navigation keeps the document alive, so the normal settle
    // pass sees it. Any other navigation may unload the page before settle
    // (e.g. location.href = value -> /value), so the scanner must persist the
    // finding and start the execution probe immediately.
    if (!isJs) {
      const src = this.docUrl(page);
      this.emit('navflow', page, Object.assign({}, flow, {
        scanBase: src,
        route: src
      }));
    }
  }

  onRequest(msg) {
    const page = this.pageOf(msg.sessionId);
    if (!page) return;
    const r = (msg.params || {}).request || {};
    const id = (msg.params || {}).requestId;
    const reqType = (msg.params || {}).type || '';
    if (id) page.inflight.add(id);
    if (!r.url) return;
    if (r.url.indexOf('__dh_canary') !== -1) return;

    const rec = {
      sig: 'R|' + (r.method || 'GET').toUpperCase() + '|' + r.url,
      via: 'cdp', method: (r.method || 'GET').toUpperCase(), url: r.url,
      type: reqType, body: reqType, at: Date.now()
    };
    if (!page.requests.some((x) => x.sig === rec.sig)) {
      page.requests.push(rec);
      if (page.requests.length > 400) page.requests.shift();
    }

    // driver-side CSPT backup: canary marker in the path of an API-style request.
    // Images/scripts/documents fetching JSON are NOT CSPT candidates.
    const apiTypes = { Fetch: 1, XHR: 1, Ping: 1, Other: 1 };
    if (page.markers.size && apiTypes[reqType]) {
      const q = r.url.indexOf('?');
      const path = q < 0 ? r.url : r.url.slice(0, q);
      const hits = [];
      page.markers.forEach((info, marker) => {
        if (isBlockedParamKey(this.cfg, page.url, info.kind, info.key)) return;
        if (path.indexOf(marker) !== -1) hits.push({ key: info.key, marker: marker, taint: 'driver-marker', kind: info.kind || '' });
      });
      if (hits.length) {
        const sig = 'C|' + rec.method + '|' + r.url;
        if (!page.cspt.some((c) => c.sig === sig)) {
          const cspt = { sig, via: 'driver', method: rec.method, url: r.url, hits: hits, stack: '', at: Date.now() };
          page.cspt.push(cspt);
          this.emit('cspt', page, cspt);
        }
      }
    }
  }

  onResponse(msg) {
    const page = this.pageOf(msg.sessionId);
    if (!page) return;
    const r = (msg.params || {}).response || {};
    if (!r.url) return;
    page.responses.set(r.url, {
      mime: String(r.mimeType || '').toLowerCase(),
      status: r.status || 0,
      at: Date.now()
    });
    if (page.responses.size > 800) {
      const first = page.responses.keys().next().value;
      page.responses.delete(first);
    }
    this.emit('response', page);
  }

  onLog(msg) {
    const page = this.pageOf(msg.sessionId);
    if (!page) return;
    const e = (msg.params || {}).entry || {};
    if (!e.text) return;
    page.cspEvents.push({ text: String(e.text), source: e.source || '', level: e.level || '', at: Date.now() });
    if (page.cspEvents.length > 100) page.cspEvents.shift();
  }

  hookCfg(root) {
    const page = this.pages.get(root);
    const pageUrl = page ? page.url : '';
    const canary = (page ? page.canary : []).filter((c) => c && !isBlockedParamKey(this.cfg, pageUrl, c.kind, c.key));
    return {
      canary: canary,
      blocked: this.cfg.blockedOrigins,
      blockedParams: this.cfg.blockedParams || {},
      captureResponses: !!this.cfg.captureResponses,
      hookFunction: true,
      hookEval: this.cfg.hookEval !== false
    };
  }

  async navigate(page, url, opts) {
    page.driverNavUrl = String(url || '');
    page.driverNavUntil = Date.now() + 800;
    const params = { url };
    if (opts && opts.referrer) params.referrer = opts.referrer;
    await this.cdp.send('Page.navigate', params, page.id);
  }

  async evaluate(page, expression, opts) {
    const o = opts || {};
    const call = this.cdp.send('Runtime.evaluate', {
      expression,
      returnByValue: o.returnByValue !== false,
      awaitPromise: false,
      userGesture: !!o.userGesture,
      silent: true
    }, page.id);
    const timeoutMs = Number(o.timeoutMs || 6000);
    const r = await Promise.race([
      call.catch(() => null),
      new Promise((resolve) => setTimeout(() => resolve(null), timeoutMs))
    ]);
    if (!r || r.exceptionDetails) return undefined;
    return r.result ? r.result.value : undefined;
  }

  async stopLoading(page) {
    try { await this.cdp.send('Page.stopLoading', {}, page.id); } catch (e) {}
  }

  async setCanary(page, canaryList) {
    const cleanList = (canaryList || []).filter((c) => c && !isBlockedParamKey(this.cfg, page.url, c.kind, c.key));
    page.canary = cleanList;
    page.markers = new Map();
    for (const c of cleanList) page.markers.set(c.marker, { key: c.key, kind: c.kind || '' });

    const sids = [page.id];
    for (const [sid, rec] of this.sessions) {
      if (rec.root === page.id && sid !== page.id) sids.push(sid);
    }
    for (const sid of sids) {
      try {
        const cur = this.scripts.get(sid);
        if (cur && cur.identifier) {
          await this.cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: cur.identifier }, sid).catch(() => {});
        }
        const src = hooks.build(this.hookCfg(page.id));
        const r = await this.cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: src, runImmediately: false }, sid);
        this.scripts.set(sid, { identifier: r.identifier, src });
      } catch (e) { /* iframe may be gone */ }
    }
    try {
      await this.cdp.send('Runtime.evaluate', {
        expression: 'window.__dh && window.__dh.update(' + JSON.stringify({ canary: cleanList, blockedParams: this.cfg.blockedParams || {} }) + ')'
      }, page.id);
    } catch (e) {}
  }

  filterPageBlocked(page) {
    if (!page) return;
    const url = page.url || (page.scan && page.scan.baseUrl) || '';
    const blocked = blockedParamsFor(this.cfg, url);
    if (!blocked.length) return;
    const blockedSet = new Set(blocked);
    const isBlockedHit = (h) => h && isParamSourceKind(h.kind) && blockedSet.has(String(h.key));
    if (page.sources) {
      for (const [k, s] of Array.from(page.sources.entries())) {
        if (s && isParamSourceKind(s.kind) && blockedSet.has(String(s.key))) page.sources.delete(k);
      }
    }
    const filterFlows = (flows) => {
      if (!Array.isArray(flows)) return flows;
      for (const f of flows) {
        if (!f || !Array.isArray(f.hits)) continue;
        f.hits = f.hits.filter((h) => !isBlockedHit(h));
      }
      return flows.filter((f) => f && Array.isArray(f.hits) && f.hits.length);
    };
    const filterCspt = (cspt) => {
      if (!Array.isArray(cspt)) return cspt;
      for (const c of cspt) {
        if (!c || !Array.isArray(c.hits)) continue;
        c.hits = c.hits.filter((h) => !isBlockedHit(h));
      }
      return cspt.filter((c) => c && Array.isArray(c.hits) && c.hits.length);
    };
    if (Array.isArray(page.flows)) page.flows = filterFlows(page.flows);
    if (Array.isArray(page.cspt)) page.cspt = filterCspt(page.cspt);
    if (page._carry) {
      if (Array.isArray(page._carry.flows)) page._carry.flows = filterFlows(page._carry.flows);
      if (Array.isArray(page._carry.cspt)) page._carry.cspt = filterCspt(page._carry.cspt);
    }
    if (Array.isArray(page.canary)) {
      page.canary = page.canary.filter((c) => !(c && isParamSourceKind(c.kind) && blockedSet.has(String(c.key))));
    }
    if (page.markers instanceof Map) {
      for (const [marker, info] of Array.from(page.markers.entries())) {
        if (info && isParamSourceKind(info.kind) && blockedSet.has(String(info.key))) page.markers.delete(marker);
      }
    }
    if (page.scan) {
      if (page.scan.keys instanceof Map) {
        for (const k of Array.from(page.scan.keys.keys())) if (blockedSet.has(String(k))) page.scan.keys.delete(k);
      }
      if (page.scan.canaryKeys instanceof Set) {
        for (const k of Array.from(page.scan.canaryKeys)) if (blockedSet.has(String(k))) page.scan.canaryKeys.delete(k);
      }
    }
    if (page._scanStats) {
      if (page._scanStats.testedKeys instanceof Set) {
        for (const k of Array.from(page._scanStats.testedKeys)) if (blockedSet.has(String(k))) page._scanStats.testedKeys.delete(k);
      }
      if (page._scanStats.runtimeKeys instanceof Set) {
        for (const k of Array.from(page._scanStats.runtimeKeys)) if (blockedSet.has(String(k))) page._scanStats.runtimeKeys.delete(k);
      }
    }
  }

  async refreshBlockedConfig() {
    for (const page of this.pages.values()) {
      this.filterPageBlocked(page);
      try { await this.setCanary(page, page.canary || []); } catch (e) {}
    }
  }

  async confirmAlive() {
    try {
      const v = await this.cdp.send('Browser.getVersion');
      return !!(v && v.product);
    } catch (e) { return false; }
  }
}

module.exports = { Collector };
