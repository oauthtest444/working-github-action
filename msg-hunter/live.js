'use strict';

/*
 * Live mode: attach to the browser the user is already browsing in.
 *
 *   node ui.js [port]          starts this watcher + the panel
 *
 * Every page target on the CDP endpoint (default localhost:9335) gets the
 * msg-hunter hooks installed before page scripts run; navigation keeps the
 * hooks; message listeners and sinks stream back over Runtime.addBinding.
 * The panel reads the in-memory snapshot via /api/live.
 */

const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');
const { Hunter, HOOK_SRC } = require('./hunter');
const { createCdpHttp, rewriteLoopback, errorText, LOOPBACK_HOSTS } = require('./cdp-util');
const { loadHeaderFile, mergeRequestHeaders } = require('./auth-headers');
const { buildProbes, buildTargetedProbes, probeInitExpression, probeDiscoveryExpression, probeReadsExpression, probeSetListExpression, probeDispatchExpression, probeSelfExpression, probeCleanupExpression, probeIsNav, typesFromScript, collectTypeCandidates } = require('./probe');

const RESULTS = path.join(__dirname, 'results');
const POLL_MS = 2000;

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function sourceOfField(meta) {
  const f = String((meta && meta.field) || '');
  if (!f) return 'probe';
  return f.indexOf('e.data') === 0 ? f : 'e.data.' + f;
}

// A CDP call that never answers must not wedge the watcher (background tabs can
// stall Debugger/Runtime responses). Bound every probe-critical call.
function withTimeout(p, ms, label) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error((label || 'cdp') + ' timeout')), ms);
    Promise.resolve(p).then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); reject(e); }
    );
  });
}

function connect(wsUrl) {
  const ws = new WebSocket(wsUrl, { perMessageDeflate: false });
  let nextId = 0;
  const pending = new Map();
  const listeners = new Set();

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch (e) { return; }
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message));
      else p.resolve(msg.result);
      return;
    }
    if (msg.method) {
      for (const fn of Array.from(listeners)) {
        try { fn(msg); } catch (e) {}
      }
    }
  });

  const ready = new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });

  function send(method, params) {
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      try { ws.send(JSON.stringify({ id, method, params: params || {} })); }
      catch (e) { pending.delete(id); reject(e); }
    });
  }

  function on(fn) { listeners.add(fn); return () => listeners.delete(fn); }

  return { ws, ready, send, on };
}

class LiveHunter {
  constructor(opts) {
    const o = opts || {};
    this.port = Number(o.port || process.env.MH_CDP_PORT || 9335);
    const hosts = o.host ? [o.host].concat(LOOPBACK_HOSTS.filter((h) => h !== o.host)) : undefined;
    this.cdpHttp = createCdpHttp(this.port, { hosts });
    this.hunter = new Hunter({ debugPort: this.port });
    this.tabs = new Map();
    this.cdp = { ok: false, host: '', port: this.port, browser: '', error: '' };
    this.probeFails = 0;
    this.timer = null;
    this.stopped = false;
    this.writing = null;
    this.lastWrite = 0;
    try {
      this.authHeaders = loadHeaderFile(process.env.MH_AUTH_HEADERS_FILE ||
        path.join(__dirname, '..', 'headers.txt'));
    } catch (e) {
      this.authHeaders = [];
      console.error('msg-hunter: auth headers load failed: ' + e.message);
    }
    if (this.authHeaders.length) {
      console.log('msg-hunter: auth headers loaded: ' + this.authHeaders.map((h) => h.name).join(', '));
    }
  }

  start() {
    this.loop();
    return this;
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    for (const t of this.tabs.values()) {
      try { t.cdp && t.cdp.ws.close(); } catch (e) {}
    }
  }

  async loop() {
    if (this.stopped) return;
    try {
      await this.poll();
    } catch (e) {
      this.cdp.ok = false;
      this.cdp.error = e.message;
    }
    this.scheduleWrite();
    if (!this.stopped) this.timer = setTimeout(() => this.loop(), POLL_MS);
  }

  async probe() {
    try {
      const r = await this.cdpHttp.request('GET', '/json/version', 1200);
      const v = r.data || {};
      this.cdp = { ok: true, host: r.host, port: this.port, browser: v.Browser || '', error: '' };
      return r.host;
    } catch (e) {
      this.cdp = {
        ok: false,
        host: '',
        port: this.port,
        browser: '',
        error: errorText(e)
      };
      return '';
    }
  }

  async poll() {
    const host = await this.probe();
    if (!host) {
      // The browser (or its CDP endpoint) is gone. Do not keep showing tabs
      // that no longer exist: clear them after a short grace period so a
      // single transient probe error does not drop live state.
      this.probeFails = (this.probeFails || 0) + 1;
      if (this.probeFails >= 2 && this.tabs.size) {
        this.clearTabs();
        this.scheduleWrite();
      }
      return;
    }
    this.probeFails = 0;
    let list;
    try {
      const r = await this.cdpHttp.request('GET', '/json/list', 2500);
      list = r.data;
    } catch (e) {
      this.cdp.ok = false;
      this.cdp.error = errorText(e);
      this.probeFails = (this.probeFails || 0) + 1;
      if (this.probeFails >= 2 && this.tabs.size) {
        this.clearTabs();
        this.scheduleWrite();
      }
      return;
    }
    if (!Array.isArray(list)) return;

    const alive = new Set();
    for (const t of list) {
      // Cross-origin iframes run as separate OOPIF targets (type "iframe").
      // They are where many postMessage sinks live, so attach to them too.
      if (!t || (t.type !== 'page' && t.type !== 'iframe') || !t.webSocketDebuggerUrl) continue;
      alive.add(t.id);
      const wsUrl = rewriteLoopback(t.webSocketDebuggerUrl, host);
      const existing = this.tabs.get(t.id);
      if (existing) {
        if (!existing.wsOpen && !existing.attaching) this.attach(existing, wsUrl);
        continue;
      }
      const tab = this.newTabState(t);
      tab.frame = t.type === 'iframe';
      if (t.parentId) tab.parentId = t.parentId;
      this.tabs.set(t.id, tab);
      this.attach(tab, wsUrl);
    }

    // Only tabs present in the browser's target list stay in the sidebar.
    this.prune(alive);
  }

  newTabState(t) {
    return {
      id: t.id,
      title: t.title || '',
      url: t.url || '',
      wsOpen: false,
      attaching: false,
      at: Date.now(),
      loadSeq: 0,
      loadAt: 0,
      probing: false,
      probe: null,
      probedRoutes: {},
      scriptMeta: [],
      state: {
        url: t.url || '',
        title: t.title || '',
        targetId: t.id,
        listeners: [],
        messages: [],
        leaves: [],
        findings: [],
        guarded: [],
        requests: [],
        errors: [],
        seq: 0,
        mainFrameId: '',
        driverNavUrl: '',
        driverNavAt: 0
      }
    };
  }

  async attach(tab, wsUrl) {
    if (tab.attaching || tab.wsOpen) return;
    tab.attaching = true;
    let cdp;
    try {
      cdp = connect(wsUrl);
      tab.cdp = cdp;
      await cdp.ready;
      cdp.ws.on('error', () => {});
      cdp.on((msg) => this.onCdp(tab, msg));
      await cdp.send('Page.enable');
      await cdp.send('Runtime.enable');
      if (this.authHeaders.length) {
        try {
          await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
        } catch (e) {
          console.error('msg-hunter: auth Fetch.enable failed: ' + e.message);
        }
      }
      await cdp.send('Runtime.addBinding', { name: '__mhSend' });
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: HOOK_SRC });
      // Existing document (tab was open before the panel started): hooks are idempotent.
      await cdp.send('Runtime.evaluate', { expression: HOOK_SRC });
      tab.wsOpen = true;

      try {
        const ft = await cdp.send('Page.getFrameTree');
        const fr = ft && ft.frameTree && ft.frameTree.frame;
        if (fr) {
          tab.state.mainFrameId = fr.id || '';
          tab.state.url = fr.url || tab.state.url;
        }
      } catch (e) {}

      cdp.ws.on('close', () => {
        tab.wsOpen = false;
        this.prune();
        this.scheduleWrite();
      });
      cdp.ws.on('error', () => {});
      this.readTitle(tab);
    } catch (e) {
      tab.attaching = false;
      tab.wsOpen = false;
      try { cdp && cdp.ws.close(); } catch (err) {}
      return;
    }
    tab.attaching = false;
  }

  onFetchPaused(tab, msg) {
    const p = msg.params || {};
    if (!p.requestId || !tab.cdp) return;
    const cdp = tab.cdp;
    const requestId = p.requestId;
    const headers = mergeRequestHeaders((p.request && p.request.headers) || {}, this.authHeaders);
    // CDP can answer "Invalid InterceptionId." if the page or another handler
    // already resumed/aborted this request. Both attempts must stay caught:
    // an unhandled rejection terminates the panel process on Node 22.
    cdp.send('Fetch.continueRequest', { requestId, headers })
      .catch(() => cdp.send('Fetch.continueRequest', { requestId }))
      .catch(() => {});
  }

  readTitle(tab) {
    if (!tab.cdp || !tab.wsOpen) return;
    tab.cdp.send('Runtime.evaluate', { expression: 'document.title', returnByValue: true })
      .then((r) => {
        const v = r && r.result && r.result.value;
        if (v) tab.title = String(v).slice(0, 140);
      })
      .catch(() => {});
  }

  onCdp(tab, msg) {
    const st = tab.state;
    try {
      if (msg.method === 'Fetch.requestPaused') {
        this.onFetchPaused(tab, msg);
        return;
      }

      if (msg.method === 'Debugger.scriptParsed' && msg.params) {
        tab.scriptMeta.push(msg.params);
        if (tab.scriptMeta.length > 1500) tab.scriptMeta.splice(0, tab.scriptMeta.length - 1500);
        return;
      }

      if (msg.method === 'Runtime.bindingCalled' && msg.params && msg.params.name === '__mhSend') {
        let ev;
        try { ev = JSON.parse(msg.params.payload); } catch (e) { return; }
        this.hunter.onPageEvent(ev, st);
        if (ev.url) st.url = ev.url;
        if (st.messages.length > 100) st.messages.splice(0, st.messages.length - 100);
        if (st.leaves.length > 800) st.leaves.splice(0, st.leaves.length - 800);
        if (st.findings.length > 500) st.findings.splice(0, st.findings.length - 500);
        tab.at = Date.now();
        if (ev.type === 'listener' && this.isProbeable(ev.data)) this.maybeProbe(tab);
        this.scheduleWrite();
        return;
      }

      if (msg.method === 'Page.frameNavigated' && msg.params && msg.params.frame) {
        const f = msg.params.frame;
        if (f.parentId) return;
        st.url = f.url || st.url;
        st.title = f.url || st.title;
        st.mainFrameId = f.id || st.mainFrameId;
        // New document: route-scoped observations restart; findings are kept.
        st.listeners = [];
        st.messages = [];
        st.leaves = [];
        tab.probedRoutes = {};
        tab.url = st.url;
        this.scheduleWrite();
        return;
      }

      if (msg.method === 'Page.loadEventFired') {
        tab.loadSeq = (tab.loadSeq || 0) + 1;
        tab.loadAt = Date.now();
        this.readTitle(tab);
        // The bundle that registers the message bus often finishes after the
        // first listener appears; allow one fresh probe pass now that it is loaded.
        const lsig = tab.state.url || '';
        if (lsig) delete tab.probedRoutes[lsig];
        if (this.hasWeakWindowListener(tab)) this.maybeProbe(tab, 3500);
        return;
      }

      if (msg.method === 'Page.frameScheduledNavigation' && msg.params) {
        this.hunter.onScheduledNav(msg.params, st);
        this.scheduleWrite();
        return;
      }

      if (msg.method === 'Runtime.exceptionThrown' && msg.params) {
        const d = msg.params.exceptionDetails || {};
        const text = (d.exception && (d.exception.description || d.exception.value)) || d.text || '';
        if (text && st.errors.length < 20) st.errors.push(String(text).split('\n')[0].slice(0, 200));
      }
    } catch (e) {}
  }

  isProbeable(d) {
    if (!d || d.event !== 'message') return false;
    const g = d.guard || {};
    if (g.strength !== 'weak' && g.strength !== 'none') return false;
    const target = String(d.target || '');
    return target === 'window' || target === 'window.onmessage';
  }

  maybeProbe(tab, delay) {
    if (tab.probing) {
      // Never let a stalled probe disable probing for the rest of the session.
      if (Date.now() - (tab.probeAt || 0) < 60000) return;
      tab.probing = false;
    }
    const sig = tab.state.url || '';
    if (!sig || tab.probedRoutes[sig]) return;
    if (tab.autoProbeTimer) clearTimeout(tab.autoProbeTimer);
    const wait = delay == null ? 6000 : delay;
    tab.autoProbeTimer = setTimeout(() => {
      tab.autoProbeTimer = null;
      if (tab.probedRoutes[sig] || !tab.wsOpen) return;
      tab.probedRoutes[sig] = true;
      this.runProbe(tab).catch(() => {});
    }, wait);
  }

  hasWeakWindowListener(tab) {
    return (tab.state.listeners || []).some((l) => {
      const g = l.guard || {};
      return l.event === 'message' &&
        (l.target === 'window' || l.target === 'window.onmessage') &&
        (g.strength === 'weak' || g.strength === 'none');
    });
  }

  async collectTypes(tab) {
    const out = [];
    const cdp = tab.cdp;
    if (!cdp || !tab.wsOpen) return out;
    tab.scriptMeta = [];
    try { await withTimeout(cdp.send('Debugger.enable'), 5000, 'Debugger.enable'); } catch (e) { return out; }
    // Wait until scriptParsed stops arriving (bounded).
    let last = -1;
    for (let i = 0; i < 12; i++) {
      await sleep(200);
      if (tab.scriptMeta.length === last && tab.scriptMeta.length > 0) break;
      last = tab.scriptMeta.length;
    }
    const metas = tab.scriptMeta.slice();
    // Minified bundles are one long line, so endColumn approximates size.
    const sizeOf = (m) => (m.endLine || 0) * 200 + (m.endColumn || 0);
    metas.sort((a, b) => sizeOf(b) - sizeOf(a));
    const seenUrl = new Set();
    const fetchedUrls = [];
    let budget = 48 * 1024 * 1024;
    let fetched = 0;
    for (const m of metas) {
      if (!m || !m.url || !/^https?:/.test(m.url)) continue;
      if (seenUrl.has(m.url)) continue;
      if (fetched >= 25) break;
      seenUrl.add(m.url);
      if (budget <= 0) break;
      try {
        const r = await withTimeout(cdp.send('Debugger.getScriptSource', { scriptId: m.scriptId }), 8000, 'getScriptSource');
        const src = (r && r.scriptSource) || '';
        budget -= src.length;
        fetched++;
        fetchedUrls.push(m.url.slice(0, 160) + ' [' + src.length + ']');
        typesFromScript(src, out, 5000);
      } catch (e) {}
    }
    tab.scan = {
      at: Date.now(),
      metas: metas.length,
      fetched: fetchedUrls,
      literals: out.length,
      colons: out.filter((x) => x.indexOf(':') !== -1).slice(0, 12),
      events: out.filter((x) => /_event/i.test(x)).slice(0, 12)
    };
    try { await withTimeout(cdp.send('Debugger.disable'), 3000, 'Debugger.disable'); } catch (e) {}
    // Return raw literals: buildProbes composes prefix:suffix pairs itself and
    // pre-ranking here would drop the bare bus prefixes before composition.
    const res = out.slice(0, 6000);
    res.allow = (out.allow || []).slice(0, 60);
    res.methods = (out.methods || []).slice(0, 80);
    return res;
  }

  async runProbe(tab) {
    if (!tab || !tab.cdp || !tab.wsOpen) return { ok: false, error: 'tab not attached' };
    if (tab.probing) return { ok: false, error: 'probe already running' };
    tab.probing = true;
    tab.probeAt = Date.now();
    try {
      let extraTypes = [];
      try { extraTypes = await this.collectTypes(tab); } catch (e) {}
      const built = buildProbes({
        messages: tab.state.messages,
        listeners: tab.state.listeners,
        extraTypes
      });
      if (!built.probes.length) {
        tab.probe = { at: Date.now(), running: false, error: 'no probe payloads' };
        return { ok: false, error: 'no probe payloads' };
      }

      const before = tab.state.findings.length;
      const tokenMap = new Map((built.tokens || []).map((x) => [x.token, x]));
      tab.probe = {
        at: Date.now(), running: true, token: built.token,
        count: built.probes.length, types: built.types, executed: false
      };
      this.scheduleWrite();

      // Dynamic discovery: learn the exact fields each handler reads per type.
      // Static regexes miss `const { type, target } = e.data` and computed
      // keys. Discovery messages are inert, tagged, and dispatched through the
      // page hooks' recording Proxy / JSON.parse wrapper.
      let targeted = { probes: [], tokens: [] };
      try {
        const discItems = [];
        const seenType = new Set();
        for (const p of built.probes) {
          if (p.channel === 'self' || p.phase === 2) continue;
          if (p.kind !== 'object' || p.style !== 'plain') continue;
          const label = p.type || 'generic';
          if (seenType.has(label)) continue;
          seenType.add(label);
          const js = JSON.stringify(p.data);
          discItems.push({ t: label, json: false, d: p.data });
          discItems.push({ t: label, json: true, d: js });
          try { discItems.push({ t: label, json: true, d: Buffer.from(js, 'utf8').toString('base64') }); } catch (e) {}
        }
        if (discItems.length) {
          await withTimeout(tab.cdp.send('Runtime.evaluate', {
            expression: probeDiscoveryExpression(discItems.slice(0, 90)), returnByValue: true
          }), 8000, 'probe-discovery');
          const rr = await withTimeout(tab.cdp.send('Runtime.evaluate', {
            expression: probeReadsExpression(), returnByValue: true
          }), 4000, 'probe-reads');
          const recs = JSON.parse((rr && rr.result && rr.result.value) || '[]');
          const pathsByType = {};
          const jsonByType = {};
          for (const rec of recs) {
            const label = String(rec.tag || 'generic').replace(/#json$/, '') || 'generic';
            const arr = pathsByType[label] || (pathsByType[label] = []);
            for (const p of rec.paths || []) {
              if (arr.indexOf(p) === -1 && arr.length < 24) arr.push(p);
            }
            for (const j of rec.json || []) {
              const jarr = jsonByType[label] || (jsonByType[label] = []);
              if (jarr.indexOf(j) === -1 && jarr.length < 8) jarr.push(j);
            }
          }
          targeted = buildTargetedProbes(pathsByType, built.hints, jsonByType);
          if (targeted.probes.length) {
            for (const p of targeted.probes) built.probes.push(p);
            for (const t of targeted.tokens) {
              built.tokens.push(t);
              tokenMap.set(t.token, t);
            }
          }
        }
      } catch (e) {}

      let q = ['http://mh-probe.test'];
      let startHref = String(tab.state.url || '');
      let navigated = false;
      try {
        const init = await withTimeout(tab.cdp.send('Runtime.evaluate', {
          expression: probeInitExpression(built.probes, built.origins),
          returnByValue: true
        }), 15000, 'probe-init');
        const initMeta = JSON.parse((init && init.result && init.result.value) || '{}');
        if (Array.isArray(initMeta.q) && initMeta.q.length) q = initMeta.q;
        if (initMeta.href) startHref = String(initMeta.href);
      } catch (e) {
        navigated = true;
      }

      const baseDoc = (() => {
        try { const u = new URL(startHref); return u.origin + u.pathname + u.search; }
        catch (e) { return ''; }
      })();
      const sameDoc = (href) => {
        if (!href) return true;
        try {
          const u = new URL(String(href), startHref);
          return !baseDoc || (u.origin + u.pathname + u.search) === baseDoc;
        } catch (e) { return true; }
      };
      const sendList = async (list, count, pace) => {
        for (let i = 0; i < count && !navigated; i++) {
          for (const origin of q) {
            let href = '';
            try {
              const r = await withTimeout(tab.cdp.send('Runtime.evaluate', {
                expression: probeDispatchExpression(list, i, origin),
                returnByValue: true
              }), 4000, 'probe-dispatch');
              href = String((r && r.result && r.result.value) || '');
            } catch (e) {
              navigated = true;
              break;
            }
            if (!sameDoc(href)) { navigated = true; break; }
            if (pace) await sleep(pace);
          }
        }
      };

      // Targeted pass: dispatch the discovered per-type field payloads first,
      // while the page is still on the original document.
      if (targeted.probes.length && !navigated) {
        const tgtNonNav = targeted.probes.filter((p) => !probeIsNav(p.data)).map((p) => p.data);
        const tgtNav = targeted.probes.filter((p) => probeIsNav(p.data)).map((p) => p.data);
        try {
          await withTimeout(tab.cdp.send('Runtime.evaluate', {
            expression: probeSetListExpression('Targeted', tgtNonNav), returnByValue: true
          }), 4000, 'probe-targeted-set');
          await withTimeout(tab.cdp.send('Runtime.evaluate', {
            expression: probeSetListExpression('TargetedNav', tgtNav), returnByValue: true
          }), 4000, 'probe-targeted-nav-set');
        } catch (e) {}
        await sendList('targeted', tgtNonNav.length, 0);
        await sendList('targetedNav', tgtNav.length, 25);
      }

      // javascript: URL probes must run one per task or the browser replaces
      // the pending navigation. Page timers are throttled in background tabs,
      // so pace from Node instead of a setTimeout queue inside the page.
      const navProbes = built.probes.filter((p) => p.channel !== 'self' && p.phase !== 2 && p.nav);
      const laterProbes = built.probes.filter((p) => p.channel !== 'self' && p.phase === 2);
      const selfProbes = built.probes.filter((p) => p.channel === 'self');
      await sendList('nav', navProbes.length, 25);
      await sendList('later', laterProbes.length, 30);
      if (!navigated && selfProbes.length) {
        try {
          await withTimeout(tab.cdp.send('Runtime.evaluate', {
            expression: probeSelfExpression(), returnByValue: true
          }), 5000, 'probe-self');
        } catch (e) {}
      }

      // Payloads append their token to window.__mhxA when they execute. Each
      // message type has its own token, so execution is attributable. The
      // window.name marker survives a later probe navigating the page away.
      // img/onerror execution is async, so poll and merge for a few seconds.
      let executedTokens = [];
      const readTokens = async () => {
        try {
          const r = await withTimeout(tab.cdp.send('Runtime.evaluate', {
            expression: 'JSON.stringify({x:window.__mhxA||[],n:(function(){var m=String(window.name||"").split("~MHX:"),o=[];for(var i=1;i<m.length;i++){o.push(m[i].split(";")[0])}return o})()})',
            returnByValue: true
          }), 4000, 'sentinel');
          let arr = [];
          try {
            const parsed = JSON.parse((r && r.result && r.result.value) || '{}');
            arr = [].concat(parsed.x || [], parsed.n || []);
          } catch (e) {}
          for (const t of arr) {
            if (tokenMap.has(t) && executedTokens.indexOf(t) === -1) executedTokens.push(t);
          }
        } catch (e) {}
      };
      await sleep(500);
      for (let i = 0; i < 4; i++) {
        await readTokens();
        if (i < 3) await sleep(500);
      }
      try {
        await withTimeout(tab.cdp.send('Runtime.evaluate', {
          expression: probeCleanupExpression(), returnByValue: true
        }), 4000, 'probe-cleanup');
      } catch (e) {}

      // Tag findings that contain a probe token, then collapse duplicates so
      // the panel shows one row per (message type, sink kind) instead of one
      // row per payload field.
      const matchedExternal = new Set();
      const matchedSelf = new Set();
      for (const f of tab.state.findings) {
        if (f.probe) continue;
        // Attribute a probe only when the token reached the sink argument
        // itself (not merely a matching message leaf).
        const val = String(f.sinkValue == null ? '' : f.sinkValue);
        // Longest token wins: field tokens extend the per-type base token, so
        // the base token is a substring of every field token.
        let bestTok = '';
        let bestInfo = null;
        for (const [tokv, info] of tokenMap) {
          if (tokv.length <= bestTok.length) continue;
          if (val.indexOf(tokv) === -1) continue;
          bestTok = tokv;
          bestInfo = info;
        }
        if (bestInfo) {
          f.probe = true;
          f.probeType = bestInfo.type;
          f.probeChannel = bestInfo.channel;
          f.executed = bestInfo.channel !== 'self' && executedTokens.indexOf(bestTok) !== -1;
          f.selfExecuted = bestInfo.channel === 'self' && executedTokens.indexOf(bestTok) !== -1;
          if (f.executed) matchedExternal.add(bestTok);
          if (f.selfExecuted) matchedSelf.add(bestTok);
        }
      }
      const groups = new Map();
      const groupInfo = new Map();
      const pref = (f) => {
        const s = String(f.source || '');
        let x = 1;
        if (/evalString/i.test(s)) x += 100;
        if (/script/i.test(s)) x += 40;
        if (/^e\.data\.data\./.test(s)) x += 10;
        return x;
      };
      for (const f of tab.state.findings) {
        if (!f.probe) continue;
        const key = String(f.probeType || '') + '|' + String(f.sink || '');
        let info = groupInfo.get(key);
        if (!info) { info = { type: f.probeType, sink: f.sink, sources: [], executed: false, selfExecuted: false }; groupInfo.set(key, info); }
        if (info.sources.length < 20 && info.sources.indexOf(f.source) === -1) info.sources.push(f.source);
        if (f.executed) info.executed = true;
        if (f.selfExecuted) info.selfExecuted = true;
        const cur = groups.get(key);
        if (!cur) groups.set(key, f);
        else if (pref(f) > pref(cur)) { cur.__drop = true; groups.set(key, f); }
        else f.__drop = true;
      }
      // Only executed findings may claim execution: promote the finding that
      // actually executed to group representative instead of stamping a
      // different (non-executed) source field with executed=true.
      const swaps = [];
      for (const [key, f] of groups) {
        const execFind = tab.state.findings.find((x) => x.probe && x.executed &&
          String(x.probeType || '') + '|' + String(x.sink || '') === key);
        if (execFind) {
          if (f !== execFind) { f.__drop = true; execFind.__drop = false; swaps.push([key, execFind]); }
          execFind.executed = true;
          continue;
        }
        const selfExecFind = tab.state.findings.find((x) => x.probe && x.selfExecuted &&
          String(x.probeType || '') + '|' + String(x.sink || '') === key);
        if (selfExecFind) {
          if (f !== selfExecFind) { f.__drop = true; selfExecFind.__drop = false; swaps.push([key, selfExecFind]); }
          selfExecFind.selfExecuted = true;
        }
      }
      for (const [key, f] of swaps) groups.set(key, f);
      tab.state.findings = tab.state.findings.filter((f) => !f.__drop);

      const execInfo = executedTokens.map((t) => tokenMap.get(t)).filter(Boolean);
      const executedTypes = Array.from(new Set(execInfo.filter((x) => x.channel !== 'self').map((x) => x.type)));
      const selfExecTypes = Array.from(new Set(execInfo.filter((x) => x.channel === 'self').map((x) => x.type)));
      // Direct eval and some JS paths are not visible to the sink hooks. An
      // executed sentinel still proves the code ran, so surface one finding per
      // (channel, type, field) that no sink finding already covers.
      const seenSynthetic = new Set();
      for (const tok of executedTokens) {
        const meta = tokenMap.get(tok);
        if (!meta) continue;
        const isSelf = meta.channel === 'self';
        if (isSelf ? matchedSelf.has(tok) : matchedExternal.has(tok)) continue;
        const key = (isSelf ? 'self|' : 'ext|') + meta.type + '|' + (meta.field || '');
        if (seenSynthetic.has(key)) continue;
        seenSynthetic.add(key);
        const guard = (tab.state.listeners[0] && tab.state.listeners[0].guard) ||
          { strength: 'none', origin: 'none', source: 'none', evidence: '' };
        tab.state.findings.push({
          id: 'PM-' + String(++tab.state.seq).padStart(3, '0'),
          type: isSelf ? 'postMessage -> JS execution (self-probe)' : 'postMessage -> JS execution (probe)',
          source: sourceOfField(meta),
          sink: 'script execution',
          route: tab.state.url,
          messageOrigin: isSelf ? 'self-probe' : 'probe',
          sourceWindow: isSelf ? 'self' : 'external',
          guard: guard,
          probeType: meta.type,
          probeChannel: meta.channel,
          probeField: meta.field || '',
          value: tok,
          probe: true,
          executed: !isSelf,
          selfExecuted: isSelf,
          synthetic: true,
          sinkValue: tok,
          count: 1,
          at: new Date().toISOString()
        });
      }
      let matched = 0;
      for (const f of tab.state.findings) if (f.probe) matched++;

      tab.probe = {
        at: Date.now(), running: false, token: built.token,
        count: built.probes.length, types: built.types,
        executed: executedTypes.length > 0, executedTypes,
        selfExecuted: selfExecTypes.length > 0, selfExecTypes,
        groups: Array.from(groupInfo.values()).slice(0, 12),
        matched, newFindings: tab.state.findings.length - before
      };
      this.scheduleWrite();
      return {
        ok: true, probes: built.probes.length, types: built.types.length, matched,
        executed: executedTypes.length > 0, executedTypes,
        selfExecuted: selfExecTypes.length > 0, selfExecTypes
      };
    } catch (e) {
      tab.probe = { at: Date.now(), running: false, error: e.message };
      return { ok: false, error: e.message };
    } finally {
      tab.probing = false;
      this.scheduleWrite();
    }
  }


  dropTab(id) {
    const t = this.tabs.get(id);
    if (!t) return false;
    try { if (t.autoProbeTimer) clearTimeout(t.autoProbeTimer); } catch (e) {}
    t.autoProbeTimer = null;
    t.wsOpen = false;
    this.tabs.delete(id);
    try { if (t.cdp && t.cdp.ws) t.cdp.ws.close(); } catch (e) {}
    return true;
  }

  clearTabs() {
    let changed = false;
    for (const id of Array.from(this.tabs.keys())) {
      if (this.dropTab(id)) changed = true;
    }
    return changed;
  }

  // keep: optional Set of live CDP target ids. Tabs no longer present in the
  // browser are dropped immediately; without keep, closed/offline tabs are
  // dropped while a WS is mid-attach (it will open or fail on its own).
  prune(keep) {
    let changed = false;
    for (const id of Array.from(this.tabs.keys())) {
      const t = this.tabs.get(id);
      if (keep) {
        if (!keep.has(id)) changed = this.dropTab(id) || changed;
      } else if (!t.attaching && !t.wsOpen) {
        changed = this.dropTab(id) || changed;
      }
    }
    if (changed) this.scheduleWrite();
  }

  probeTab(id) {
    const tab = this.tabs.get(id);
    if (!tab) return Promise.resolve({ ok: false, error: 'unknown tab' });
    return this.runProbe(tab);
  }

  async reloadTab(id) {
    const tab = this.tabs.get(id);
    if (!tab || !tab.cdp || !tab.wsOpen) return { ok: false, error: 'tab not attached' };
    try {
      await tab.cdp.send('Page.reload', { ignoreCache: true });
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  clearTab(id) {
    const tab = this.tabs.get(id);
    if (!tab) return { ok: false, error: 'unknown tab' };
    const st = tab.state;
    st.listeners = [];
    st.messages = [];
    st.leaves = [];
    st.findings = [];
    st.guarded = [];
    st.requests = [];
    st.errors = [];
    tab.probe = null;
    tab.probedRoutes = {};
    tab.scan = null;
    if (tab.autoProbeTimer) clearTimeout(tab.autoProbeTimer);
    tab.autoProbeTimer = null;
    this.scheduleWrite();
    return { ok: true };
  }

  async createTab() {
    const r = await this.cdpHttp.request('PUT', '/json/new?about:blank', 8000);
    const t = r.data;
    if (!t || !t.id) throw new Error('new tab has no target id');
    return { ok: true, id: t.id, target: t };
  }

  async activateTab(id) {
    try {
      await this.cdpHttp.requestText('GET', '/json/activate/' + encodeURIComponent(String(id || '')), 5000);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: errorText(e) };
    }
  }

  async closeTab(id) {
    const sid = String(id || '');
    this.dropTab(sid);
    try {
      await this.cdpHttp.requestText('GET', '/json/close/' + encodeURIComponent(sid), 5000);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: errorText(e) };
    }
  }

  async navigateTab(id, url) {
    const tab = this.tabs.get(String(id || ''));
    if (!tab || !tab.cdp || !tab.wsOpen) return { ok: false, error: 'tab not attached' };
    try {
      const r = await withTimeout(tab.cdp.send('Page.navigate', { url: String(url || '') }), 10000, 'Page.navigate');
      if (r && r.errorText) return { ok: false, error: String(r.errorText) };
      return { ok: true };
    } catch (e) {
      return { ok: false, error: errorText(e) };
    }
  }

  scheduleWrite() {
    const now = Date.now();
    if (now - this.lastWrite < 300) {
      if (this.writing) return;
    }
    this.lastWrite = now;
    clearTimeout(this.writing);
    this.writing = setTimeout(() => {
      this.writing = null;
      try {
        fs.mkdirSync(RESULTS, { recursive: true });
        fs.writeFileSync(path.join(RESULTS, 'live-state.json'), JSON.stringify(this.snapshot(), null, 2));
      } catch (e) {}
    }, 300);
  }

  snapshot() {
    const tabs = [];
    for (const t of this.tabs.values()) {
      const st = t.state;
      tabs.push({
        id: t.id,
        title: t.title || '',
        url: st.url || t.url || '',
        status: t.wsOpen ? 'live' : (t.attaching ? 'attaching' : 'offline'),
        frame: !!t.frame,
        parentId: t.parentId || '',
        at: t.at,
        loadSeq: t.loadSeq || 0,
        loadAt: t.loadAt || 0,
        probing: !!t.probing,
        probe: t.probe || null,
        scan: t.scan || null,
        listeners: st.listeners,
        messages: st.messages.map((m) => ({
          id: m.id,
          origin: m.origin,
          sourceKind: m.sourceKind,
          route: m.route || '',
          guard: m.guard,
          dataType: m.dataType,
          preview: m.preview,
          leaves: m.leaves,
          at: m.at
        })),
        findings: st.findings,
        guarded: st.guarded,
        requests: st.requests,
        errors: st.errors
      });
    }
    tabs.sort((a, b) => {
      const la = a.status === 'live' ? 0 : 1;
      const lb = b.status === 'live' ? 0 : 1;
      if (la !== lb) return la - lb;
      return b.at - a.at;
    });
    return {
      updatedAt: new Date().toISOString(),
      cdp: this.cdp,
      tabs
    };
  }
}

module.exports = { LiveHunter };

if (require.main === module) {
  const live = new LiveHunter({ port: process.argv[2] }).start();
  process.on('SIGINT', () => { live.stop(); process.exit(0); });
  console.log('msg-hunter live watcher (CDP ' + live.port + ')');
  setInterval(() => {
    const s = live.snapshot();
    console.log('cdp=' + (s.cdp.ok ? 'up' : 'down') + ' tabs=' + s.tabs.length +
      ' findings=' + s.tabs.reduce((n, t) => n + t.findings.length, 0));
  }, 5000);
}
