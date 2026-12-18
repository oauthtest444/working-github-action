'use strict';

/*
 * postMessage hunter — prototype.
 *
 * Attaches to a dedicated Brave/Chrome tab, installs page hooks, then records:
 *   - message listeners and their origin/source guard strength
 *   - inbound messages: origin, source window, and every flattened e.data leaf
 *   - sink writes where a message leaf appears (HTML/JS/URL/navigation)
 *   - state-changing fetch/XHR/beacon requests with a message leaf in the path
 *
 * Reports only flows whose guard is missing or weak.
 */

const WebSocket = require('ws');
const { pageHooks } = require('./hooks');
const { createCdpHttp, rewriteLoopback } = require('./cdp-util');

const HOOK_SRC = '(' + pageHooks.toString() + ')();';
const DEFAULT_DEBUG_PORT = 9335;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const cdpClients = new Map();

function cdpFor(port) {
  const key = Number(port);
  if (!cdpClients.has(key)) cdpClients.set(key, createCdpHttp(key));
  return cdpClients.get(key);
}

async function newTab(port) {
  const r = await cdpFor(port).request('PUT', '/json/new?about:blank', 5000);
  const t = r.data;
  if (!t || !t.webSocketDebuggerUrl) throw new Error('new tab has no CDP endpoint');
  t.webSocketDebuggerUrl = rewriteLoopback(t.webSocketDebuggerUrl, r.host);
  return t;
}

async function closeTab(port, id) {
  try { await cdpFor(port).requestText('GET', '/json/close/' + encodeURIComponent(id), 5000); } catch (e) {}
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
      ws.send(JSON.stringify({ id, method, params: params || {} }));
    });
  }

  function on(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  return { ws, ready, send, on };
}

function waitFor(cdp, method, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      off();
      resolve(null);
    }, timeoutMs);
    const off = cdp.on((msg) => {
      if (done || msg.method !== method) return;
      done = true;
      clearTimeout(timer);
      off();
      resolve(msg.params || {});
    });
  });
}

function isTrivialLeafValue(v) {
  const s = String(v == null ? '' : v).trim();
  if (s.length < 4) return true;
  if (/^(true|false|null|undefined|nan|about:blank|about:blank#blocked|http:|https:|wss:|javascript:|data:|blob:|file:|about:)$/i.test(s)) return true;
  if (/^(?:https?|wss?|javascript|data|blob|file|about|chrome|mailto|tel):?(?:\/\/?)?$/i.test(s)) return true;
  if (/^-?\d{1,3}$/.test(s)) return true;
  return false;
}

function matchLeaves(text, leaves, minLen) {
  const out = [];
  const seen = new Set();
  const val = String(text == null ? '' : text);
  const min = Math.max(minLen || 8, 8);
  for (let i = leaves.length - 1; i >= 0 && out.length < 6; i--) {
    const l = leaves[i];
    if (!l || !l.value) continue;
    const lv = String(l.value);
    if (isTrivialLeafValue(lv) || seen.has(l.path)) continue;
    const exact = val === lv;
    const sub = !exact && lv.length >= min && val.indexOf(lv) !== -1;
    if (exact || sub) {
      seen.add(l.path);
      out.push(l);
    }
  }
  return out;
}

function sinkType(sink) {
  const s = String(sink || '');
  if (/^(innerHTML|outerHTML|insertAdjacentHTML|document\.|Range\.|script\.)/.test(s)) return 'postMessage -> HTML sink';
  if (/^(eval|setTimeout|setInterval|Function)$/.test(s)) return 'postMessage -> JS sink';
  if (s.indexOf('setAttribute:on') === 0) return 'postMessage -> event handler sink';
  if (/^(window\.open|location\.)/.test(s)) return 'postMessage -> navigation sink';
  if (s.indexOf('setAttribute:') === 0 || /\.(src|href|action|data|srcdoc)$/.test(s)) return 'postMessage -> URL sink';
  return 'postMessage -> sink';
}

function isWeak(guard) {
  if (!guard) return true;
  return guard.strength === 'none' || guard.strength === 'weak';
}

function addFinding(state, f) {
  const key = f.type + '|' + f.sink + '|' + f.source + '|' + String(f.value || '').slice(0, 80) + '|' + String(f.messageOrigin || '') + '|' + String(f.route || '');
  const existing = state.findings.find((x) => x.key === key);
  if (existing) { existing.count++; return null; }
  f.key = key;
  f.id = 'PM-' + String(++state.seq).padStart(3, '0');
  f.count = 1;
  f.at = new Date().toISOString();
  state.findings.push(f);
  return f;
}

class Hunter {
  constructor(opts) {
    const o = opts || {};
    this.debugPort = Number(o.debugPort || DEFAULT_DEBUG_PORT);
    this.log = o.log || (() => {});
    this.settleMs = Number(o.settleMs || 1600);
  }

  async scan(url, opts) {
    const o = opts || {};
    const settle = Number(o.settleMs || this.settleMs);
    const target = await newTab(this.debugPort);
    const cdp = connect(target.webSocketDebuggerUrl);
    const state = {
      url: url,
      targetId: target.id,
      title: '',
      listeners: [],
      messages: [],
      leaves: [],
      // Probe tokens are long-lived: the generic leaf buffer is capped, and a
      // hash navigation event can arrive after hundreds of later probe
      // messages have evicted the message that caused it.
      tokenLeaves: [],
      pendingNavs: [],
      findings: [],
      guarded: [],
      requests: [],
      navEvents: [],
      errors: [],
      seq: 0,
      mainFrameId: '',
      driverNavUrl: url,
      driverNavAt: 0
    };

    try {
      await cdp.ready;
      await cdp.send('Page.enable');
      // Background tabs throttle timers to 1/s or worse; the probe driver
      // relies on short staggered tasks, so keep the target in front.
      try { await cdp.send('Page.bringToFront'); } catch (e) {}
      await cdp.send('Runtime.enable');
      await cdp.send('Runtime.addBinding', { name: '__mhSend' });
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: HOOK_SRC });

      try {
        const ft = await cdp.send('Page.getFrameTree');
        state.mainFrameId = (ft && ft.frameTree && ft.frameTree.frame && ft.frameTree.frame.id) || '';
      } catch (e) {}

      cdp.on((msg) => this.onCdp(msg, state));

      state.driverNavAt = Date.now();
      const loaded = waitFor(cdp, 'Page.loadEventFired', 8000);
      await cdp.send('Page.navigate', { url });
      await loaded;
      await sleep(settle);

      try {
        const r = await cdp.send('Runtime.evaluate', { expression: 'document.title', returnByValue: true });
        state.title = (r && r.result && r.result.value) || '';
      } catch (e) {}

      // Optional driver runs in the live page before the tab is closed. Used by
      // the lab runner to send probes and read back execution markers.
      if (typeof o.driver === 'function') {
        try { state.driverResult = await o.driver(cdp, state); }
        catch (e) { state.driverResult = { error: e.message }; }
      }
      await sleep(250);
    } catch (e) {
      state.errors.push(e.message);
    } finally {
      try { cdp.ws.close(); } catch (e) {}
      await closeTab(this.debugPort, target.id);
    }

    state.findings.sort((a, b) => String(a.id).localeCompare(String(b.id)));
    return state;
  }

  onCdp(msg, state) {
    if (msg.method === 'Runtime.bindingCalled' && msg.params && msg.params.name === '__mhSend') {
      let ev;
      try { ev = JSON.parse(msg.params.payload); } catch (e) { return; }
      this.onPageEvent(ev, state);
      return;
    }

    if (msg.method === 'Page.frameNavigated' && msg.params && msg.params.frame) {
      const f = msg.params.frame;
      if (!f.parentId) {
        state.url = f.url || state.url;
        if (!state.mainFrameId) state.mainFrameId = f.id;
      }
      return;
    }

    if (msg.method === 'Page.frameScheduledNavigation' && msg.params) {
      this.onScheduledNav(msg.params, state);
      return;
    }

    if (msg.method === 'Runtime.exceptionThrown' && msg.params) {
      const d = msg.params.exceptionDetails || {};
      const text = (d.exception && (d.exception.description || d.exception.value)) || d.text || '';
      if (text && state.errors.length < 20) state.errors.push(String(text).split('\n')[0].slice(0, 200));
    }
  }

  onScheduledNav(p, state) {
    const url = String(p.url || '');
    if (!url) return;
    const navRec = { url: url.slice(0, 200), reason: String(p.reason || ''), hits: 0, at: Date.now() };
    if (state.navEvents && state.navEvents.length < 80) state.navEvents.push(navRec);
    if (url === state.driverNavUrl && Date.now() - state.driverNavAt < 1500) return;
    if (p.reason !== 'scriptInitiated' && p.reason !== 'anchorClick' && String(p.reason || '').indexOf('formSubmission') !== 0) return;

    let hits = matchLeaves(url, state.tokenLeaves, 6);
    if (!hits.length) hits = matchLeaves(url, state.leaves, 6);
    navRec.hits = hits.length;
    if (!hits.length) {
      // CDP can deliver the navigation event before the binding event that
      // carried the message leaves. Keep it and retry when leaves arrive.
      if (state.pendingNavs.length < 60) {
        state.pendingNavs.push({ url: url, reason: p.reason, frameId: p.frameId, at: Date.now() });
      }
      return;
    }
    this.emitNavHits(p, hits, state);
  }

  retryNavs(state) {
    if (!state.pendingNavs.length) return;
    const keep = [];
    const now = Date.now();
    for (const p of state.pendingNavs) {
      let hits = matchLeaves(p.url, state.tokenLeaves, 6);
      if (!hits.length) hits = matchLeaves(p.url, state.leaves, 6);
      if (hits.length) this.emitNavHits(p, hits, state);
      else if (now - p.at < 5000) keep.push(p);
    }
    state.pendingNavs = keep;
  }

  emitNavHits(p, hits, state) {
    const guard = hits[0].guard || { strength: 'none', origin: 'none', source: 'none', evidence: '' };
    const sink = p.reason === 'anchorClick' ? 'anchor.href' : (p.frameId && p.frameId !== state.mainFrameId ? 'location.href (subframe)' : 'location.href');

    for (const hit of hits) {
      const f = {
        type: sinkType(sink),
        source: hit.path,
        sink: sink,
        route: state.url,
        frame: p.frameId === state.mainFrameId ? 'main' : 'subframe',
        messageOrigin: hit.origin || '',
        sourceWindow: hit.sourceKind || '',
        guard: guard,
        value: hit.value,
        sinkValue: p.url || '',
        detail: 'navigation:' + p.reason,
        stack: hit.stack || ''
      };
      if (isWeak(guard)) addFinding(state, f);
      else state.guarded.push(Object.assign({ reason: 'origin/source guard: ' + guard.strength }, f));
    }
  }

  onPageEvent(ev, state) {
    const d = ev.data || {};
    if (ev.type === 'listener') {
      const sig = [d.event, d.target, d.guard && d.guard.strength, d.guard && d.guard.evidence].join('|');
      if (state.listeners.some((x) => x.sig === sig)) return;
      state.listeners.push({
        sig,
        event: d.event,
        target: d.target,
        route: ev.url || state.url || '',
        property: !!d.property,
        object: !!d.object,
        guard: d.guard || null,
        literals: d.literals || [],
        hints: d.hints || null
      });
      return;
    }

    if (ev.type === 'message') {
      const msg = {
        id: d.id,
        origin: d.origin,
        sourceKind: d.sourceKind,
        route: ev.url || state.url || '',
        dataType: d.dataType,
        preview: d.preview,
        guard: d.guard || null,
        leaves: d.leaves || [],
        at: d.at || Date.now()
      };
      state.messages.push(msg);
      for (const leaf of msg.leaves) {
        const rec = {
          path: leaf.path,
          value: leaf.value,
          msgId: msg.id,
          origin: msg.origin,
          sourceKind: msg.sourceKind,
          guard: msg.guard,
          stack: ''
        };
        state.leaves.push(rec);
        if (String(leaf.value).indexOf('MHX') !== -1) {
          state.tokenLeaves.push(rec);
          if (state.tokenLeaves.length > 100000) {
            state.tokenLeaves.splice(0, state.tokenLeaves.length - 100000);
          }
        }
      }
      if (state.leaves.length > 6000) state.leaves.splice(0, state.leaves.length - 6000);
      this.retryNavs(state);
      return;
    }

    if (ev.type === 'sink') {
      const guard = d.guard || { strength: 'none', origin: 'none', source: 'none', evidence: '' };
      const msg = state.messages.find((m) => m.id === (d.hits && d.hits[0] && d.hits[0].msgId));
      for (const hit of (d.hits || [])) {
        const f = {
          type: sinkType(d.sink),
          source: hit.path,
          sink: d.sink,
          route: ev.url || state.url,
          frame: 'main',
          messageOrigin: msg ? msg.origin : '',
          sourceWindow: msg ? msg.sourceKind : '',
          msgPreview: msg ? msg.preview : '',
          observed: true,
          guard: guard,
          value: hit.value,
          sinkValue: d.value || '',
          detail: d.detail || '',
          stack: d.stack || ''
        };
        if (isWeak(guard)) addFinding(state, f);
        else state.guarded.push(Object.assign({ reason: 'origin/source guard: ' + guard.strength }, f));
      }
      return;
    }

    if (ev.type === 'request') {
      const guard = d.guard || { strength: 'none', origin: 'none', source: 'none', evidence: '' };
      const msg = state.messages.find((m) => m.id === (d.pathHits && d.pathHits[0] && d.pathHits[0].msgId));
      const req = {
        kind: d.kind,
        method: d.method,
        url: d.url,
        route: ev.url || state.url || '',
        guard: guard,
        hits: d.pathHits || []
      };
      state.requests.push(req);
      for (const hit of (d.pathHits || [])) {
        const f = {
          type: 'postMessage -> CSPT candidate',
          source: hit.path,
          sink: d.kind + ' path',
          route: ev.url || state.url,
          frame: 'main',
          messageOrigin: msg ? msg.origin : '',
          sourceWindow: msg ? msg.sourceKind : '',
          guard: guard,
          value: hit.value,
          sinkValue: d.pathname || '',
          detail: d.method + ' ' + d.url,
          stack: d.stack || ''
        };
        if (isWeak(guard)) addFinding(state, f);
        else state.guarded.push(Object.assign({ reason: 'origin/source guard: ' + guard.strength }, f));
      }
    }
  }
}

function summarize(state) {
  const lines = [];
  lines.push('== ' + (state.title ? state.title + ' — ' : '') + state.url + ' ==');
  lines.push('listeners ' + state.listeners.length + ' | messages ' + state.messages.length +
    ' | leaves ' + state.leaves.length + ' | findings ' + state.findings.length +
    ' | guarded ' + state.guarded.length);
  for (const m of state.messages) {
    lines.push('  message #' + m.id + ' origin=' + (m.origin || '(empty)') +
      ' source=' + m.sourceKind + ' guard=' + ((m.guard && m.guard.strength) || 'none') +
      ' leaves=' + m.leaves.length + ' | ' + String(m.preview || '').slice(0, 90));
  }
  for (const f of state.findings) {
    lines.push('  ' + f.id + ' ' + f.type);
    lines.push('    ' + f.source + ' -> ' + f.sink +
      '  [origin=' + (f.messageOrigin || '?') + ' source=' + (f.sourceWindow || '?') + ']');
    if (f.guard && f.guard.evidence) lines.push('    guard: ' + f.guard.strength + ' — ' + f.guard.evidence);
    else lines.push('    guard: ' + ((f.guard && f.guard.strength) || 'none'));
    if (f.value) lines.push('    value: ' + String(f.value).slice(0, 120));
    if (f.detail) lines.push('    detail: ' + String(f.detail).slice(0, 160));
  }
  for (const g of state.guarded) {
    lines.push('  (guarded) ' + g.source + ' -> ' + g.sink + ' — ' + g.reason);
  }
  if (state.errors.length) lines.push('  errors: ' + state.errors.slice(0, 3).join(' | '));
  return lines.join('\n');
}

async function main() {
  const url = process.argv.slice(2).find((a) => /^https?:\/\//.test(a));
  if (!url) {
    console.error('usage: node hunter.js <url> [--settle ms]');
    process.exit(2);
  }
  const si = process.argv.indexOf('--settle');
  const settle = si !== -1 ? Number(process.argv[si + 1]) : undefined;
  const h = new Hunter({ settleMs: settle });
  const state = await h.scan(url, { settleMs: settle });
  console.log(summarize(state));
  const out = require('path').join(__dirname, 'results', 'last-scan.json');
  require('fs').writeFileSync(out, JSON.stringify(state, null, 2));
  console.log('\njson: ' + out);
}

module.exports = { Hunter, summarize, HOOK_SRC };

if (require.main === module) {
  main().catch((e) => { console.error('SCAN ERROR: ' + e.message); process.exit(1); });
}
