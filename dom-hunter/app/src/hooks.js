'use strict';

/*
 * Page-world hook bundle.
 * Runs before any site script (Page.addScriptToEvaluateOnNewDocument).
 * Everything is defensive: a broken hook must never break the page.
 */
function pageHooks(CFG) {
  var V = 1;
  var G = (typeof window !== 'undefined') ? window : self;
  if (G.__dh && G.__dh.v === V) return;

  var IS_WORKER = (typeof document === 'undefined');
  var IS_TOP = false;
  try { IS_TOP = (G === G.top); } catch (e) {}
  var MAX_SEEN = 8000;
  var seen = Object.create(null);
  var seenCount = 0;

  // capture natives before wrapping prototypes, so hook internals never feed the tracker
  var NATIVE = {
    slice: String.prototype.slice,
    replace: String.prototype.replace,
    trim: String.prototype.trim,
    toLowerCase: String.prototype.toLowerCase,
    toUpperCase: String.prototype.toUpperCase,
    substring: String.prototype.substring
  };
  function nslice(s, a, b) { return NATIVE.slice.call(s, a, b); }
  function nreplace(s, a, b) { return NATIVE.replace.call(s, a, b); }
  function ntrim(s) { return NATIVE.trim.call(s); }

  function SEND(type, obj) {
    try {
      if (typeof G.__dh_send !== 'function') return;
      var msg = { type: type, url: (typeof location !== 'undefined' ? String(location.href) : ''), t: Date.now() };
      if (obj) for (var k in obj) if (Object.prototype.hasOwnProperty.call(obj, k)) msg[k] = obj[k];
      G.__dh_send(JSON.stringify(msg));
    } catch (e) { /* ignore */ }
  }

  function once(sig) {
    if (seen[sig]) return false;
    if (seenCount++ > MAX_SEEN) { seen = Object.create(null); seenCount = 0; }
    seen[sig] = 1;
    return true;
  }

  function stack(skip) {
    try {
      var lines = String(new Error().stack || '').split('\n');
      return lines.slice(1 + (skip || 0), 1 + (skip || 0) + 10).join('\n');
    } catch (e) { return ''; }
  }

  function safeJson(v) {
    try {
      if (typeof v === 'string') return v;
      var s = JSON.stringify(v);
      return s == null ? String(v) : s;
    } catch (e) { return ''; }
  }

  /* ---------- blocklist ---------- */
  var BLOCKED = (CFG.blocked || []).slice(0);
  function isBlockedNow() {
    var host = '';
    var href = '';
    try { host = String(location.hostname || '').toLowerCase(); href = String(location.href || '').toLowerCase(); } catch (e) { return false; }
    for (var i = 0; i < BLOCKED.length; i++) {
      var e = String(BLOCKED[i] || '').trim().toLowerCase();
      if (!e) continue;
      if (e.indexOf('*') !== -1) {
        var hostPart = e.replace(/^https?:\/\//, '').replace(/^\*\.?/, '').replace(/^\./, '');
        if (host === hostPart || host.slice(-(hostPart.length + 1)) === '.' + hostPart) return true;
        continue;
      }
      if (e.indexOf('http://') === 0 || e.indexOf('https://') === 0) { if (href.indexOf(e) === 0) return true; continue; }
      if (host === e || host.slice(-(e.length + 1)) === '.' + e) return true;
    }
    return false;
  }
  if (isBlockedNow()) { G.__dh = { v: V, blocked: true, update: function () {} }; return; }

  /* ---------- taint registry ---------- */
  var values = new Map();    // exact string -> {key, kind}
  var markers = new Map();   // marker -> {key}
  var variants = new Map();  // derived variant -> marker
  var CANARY = new Map();    // key -> marker

  // Per-origin blocked parameters: never canary, collect or trace these keys.
  function parseBlockedParamRules(raw) {
    var rules = [];
    if (!raw || typeof raw !== 'object') return rules;
    Object.keys(raw).forEach(function (originKey) {
      var list = raw[originKey];
      if (!Array.isArray(list)) return;
      var origin = String(originKey || '').trim().toLowerCase();
      if (!origin) return;
      var params = [];
      for (var i = 0; i < list.length; i++) {
        var p = String(list[i] == null ? '' : list[i]).trim();
        if (p && p !== '__dh_canary' && params.indexOf(p) === -1) params.push(p);
      }
      if (params.length) rules.push({ origin: origin, params: params });
    });
    return rules;
  }
  var BLOCKED_PARAM_RULES = parseBlockedParamRules(CFG.blockedParams);
  var BLOCKED_PARAMS = Object.create(null);
  function recomputeBlockedParams() {
    BLOCKED_PARAMS = Object.create(null);
    var origin = '';
    var host = '';
    try {
      origin = String(location.origin || '').toLowerCase();
      host = String(location.hostname || '').toLowerCase();
    } catch (e) {}
    for (var i = 0; i < BLOCKED_PARAM_RULES.length; i++) {
      var rule = BLOCKED_PARAM_RULES[i];
      var key = rule.origin;
      var match = false;
      if (key === origin || key === host) match = true;
      else if (key.indexOf('*') !== -1) {
        var hp = key.replace(/^https?:\/\//, '').replace(/^\.?\*\.?/, '').replace(/[:/].*$/, '');
        if (hp && (host === hp || host.slice(-(hp.length + 1)) === '.' + hp)) match = true;
      } else if (key.indexOf('http://') === 0 || key.indexOf('https://') === 0) {
        try { match = new URL(key).origin.toLowerCase() === origin; } catch (e) {}
      } else if (host === key || host.slice(-(key.length + 1)) === '.' + key) {
        match = true;
      }
      if (!match) continue;
      for (var j = 0; j < rule.params.length; j++) BLOCKED_PARAMS[rule.params[j]] = 1;
    }
  }
  recomputeBlockedParams();
  function isParamBlocked(key) {
    return !!BLOCKED_PARAMS[String(key == null ? '' : key)];
  }
  function isParamSourceKind(kind) {
    return kind === 'query' || kind === 'hash' || kind === 'path';
  }
  function isBlockedParamSource(kind, key) {
    return isParamSourceKind(kind) && isParamBlocked(key);
  }
  function pruneBlockedRegistry() {
    var rmMarkers = [];
    markers.forEach(function (info, m) {
      if (info && isBlockedParamSource(info.kind, info.key)) rmMarkers.push(m);
    });
    rmMarkers.forEach(function (m) { markers.delete(m); });
    var rmCanary = [];
    CANARY.forEach(function (m, k) { if (isParamBlocked(k)) rmCanary.push(k); });
    rmCanary.forEach(function (k) { CANARY.delete(k); });
    var rmVariants = [];
    variants.forEach(function (m, v) { if (!markers.has(m)) rmVariants.push(v); });
    rmVariants.forEach(function (v) { variants.delete(v); });
    var rmValues = [];
    values.forEach(function (info, v) {
      if (info && isBlockedParamSource(info.kind, info.key)) rmValues.push(v);
    });
    rmValues.forEach(function (v) { values.delete(v); });
  }

  // Direct user control only: URL query/hash/path, URL accessors, and
  // incoming postMessage data. Cookie/storage/window.name/referrer/router/
  // response are page-written values (self-XSS) and are never tainted/tested.
  function isDirectSourceKind(kind) {
    return kind === 'query' || kind === 'hash' || kind === 'path' || kind === 'url' || kind === 'postmessage';
  }

  (CFG.canary || []).forEach(function (c) {
    if (!c || !c.key || !c.marker || !isDirectSourceKind(c.kind) || isBlockedParamSource(c.kind, c.key)) return;
    markers.set(String(c.marker), { key: String(c.key), kind: String(c.kind || '') });
    // CANARY feeds applyCanary()/URLSearchParams rewriting, which only handles
    // query and hash text. Path markers live in location.pathname and are
    // detected through the shared marker registry above.
    if (c.kind === 'query' || c.kind === 'hash') CANARY.set(String(c.key), String(c.marker));
  });

  function addValue(v, key, kind) {
    if (typeof v !== 'string') return;
    if (v.length < 2 || v.length > 20000) return;
    if (!values.has(v)) values.set(v, { key: key, kind: kind });
  }

  function addVariant(input, output) {
    if (typeof input !== 'string' || typeof output !== 'string') return;
    if (!input || !output || variants.size > 400) return;
    if (output.length > 200) return;
    markers.forEach(function (info, m) {
      // only direct transforms of a marker; never whole-URL/query transforms
      if (input === m && output !== m && output.indexOf(m) === -1) {
        if (!variants.has(output)) variants.set(output, m);
      }
    });
  }

  function taintHits(s) {
    if (typeof s !== 'string' || !s) return [];
    var out = [];
    markers.forEach(function (info, m) { if (s.indexOf(m) !== -1) out.push({ key: info.key, marker: m, taint: 'marker', kind: info.kind || '' }); });
    variants.forEach(function (m, v) { var info = markers.get(m) || {}; if (s.indexOf(v) !== -1) out.push({ key: info.key || '?', marker: m, taint: 'variant', kind: info.kind || '' }); });
    if (values.has(s)) {
      var vi = values.get(s);
      out.push({ key: vi.key, marker: null, taint: 'exact', kind: vi.kind || '' });
    } else if (s.length < 6000) {
      var n = 0;
      values.forEach(function (info, v) {
        if (n >= 25) return;
        if (v.length >= 8 && s.indexOf(v) !== -1) { out.push({ key: info.key, marker: null, taint: 'substring', kind: info.kind || '' }); n++; }
      });
    }
    // one hit per key, keep the strongest evidence
    var rank = { marker: 5, variant: 4, 'exact-segment': 3, exact: 2, substring: 1 };
    var best = Object.create(null);
    for (var i = 0; i < out.length; i++) {
      var h = out[i];
      if (isBlockedParamSource(h.kind, h.key)) continue;
      var cur = best[h.key];
      if (!cur || (rank[h.taint] || 0) > (rank[cur.taint] || 0)) best[h.key] = h;
    }
    var res = [];
    for (var k in best) if (Object.prototype.hasOwnProperty.call(best, k)) res.push(best[k]);
    return res;
  }

  function taintHitsPath(path) {
    var out = taintHits(path);
    if (out.length) return out;
    // compare pathnames only (the caller passes an absolute URL)
    var reqOnly = String(path || '').replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+/i, '');
    var segs = String(reqOnly || '/').split('/');
    // Skip exact-value matches that are only the site's shared static path
    // prefix (e.g. page /lab/pages/x + API /lab/api/y -> "lab" is not taint).
    var pageSegs = [];
    try { pageSegs = String(location.pathname || '').split('/'); } catch (e) {}
    var prefix = 0;
    while (prefix < segs.length && prefix < pageSegs.length && segs[prefix] === pageSegs[prefix]) prefix++;
    for (var i = 0; i < segs.length; i++) {
      var s = segs[i];
      if (!s) continue;
      if (values.has(s) && !(i <= prefix && prefix > 1)) { var vi2 = values.get(s); if (!isBlockedParamSource(vi2.kind, vi2.key)) out.push({ key: vi2.key, marker: null, taint: 'exact-segment', kind: vi2.kind || '' }); }
      markers.forEach(function (info, m) { if (s.indexOf(m) !== -1 && !isBlockedParamSource(info.kind, info.key)) out.push({ key: info.key, marker: m, taint: 'marker', kind: info.kind || '' }); });
    }
    return out.filter(function (h) { return !isBlockedParamSource(h.kind, h.key); });
  }

  /* location.pathname is LegacyUnforgeable (cannot wrap), so register the
     current path segments once per document / SPA path change. */
  function registerPathSources() {
    try {
      if (typeof location === 'undefined') return;
      var pn = String(location.pathname || '');
      source('url', 'pathname', pn);
      pn.split('/').forEach(function (seg, i) {
        if (!seg || seg.length < 2 || seg.length > 64 || i > 12) return;
        source('path', 'pathSegment', seg, { segment: i });
      });
    } catch (e) {}
  }

  /* ---------- event emitters ---------- */
  function source(kind, key, value, extra) {
    try {
      // Collect/test only directly user-controlled sources. Cookie, storage,
      // window.name, referrer, router and response values are ignored entirely.
      if (!isDirectSourceKind(kind)) return;
      if (isBlockedParamSource(kind, key)) return;
      var v = (value == null) ? '' : (typeof value === 'string' ? value : safeJson(value));
      addValue(v, key, kind);
      var sig = 'S|' + kind + '|' + key + '|' + nslice(v, 0, 90);
      if (!once(sig)) return;
      var o = { kind: kind, key: String(key), value: nslice(v, 0, 300), stack: stack(2) };
      if (extra) for (var k in extra) o[k] = extra[k];
      SEND('source', o);
    } catch (e) {}
  }

  function sink(kind, value, detail, skip) {
    try {
      var s;
      if (typeof value === 'string') s = value;
      else if (value == null) return;
      else s = String(value);
      if (!s || s.length > 100000) return;
      var hits = taintHits(s).filter(function (h) { return isDirectSourceKind(h.kind); });
      if (!hits.length) return;
      var st = stack(typeof skip === 'number' ? skip : 2);
      var sig = 'F|' + kind + '|' + hits.map(function (h) { return h.key; }).join(',') + '|' + st.split('\n')[0];
      if (!once(sig)) return;
      SEND('flow', { sink: kind, detail: detail || '', value: nslice(s, 0, 400), hits: hits, stack: st });
    } catch (e) {}
  }

  function reqSink(via, method, url, body) {
    try {
      var abs = String(url || '');
      try { abs = new URL(abs, String(location.href)).href; } catch (e) {}
      var m = String(method || 'GET').toUpperCase();
      var sig = 'R|' + m + '|' + nslice(abs, 0, 300);
      if (once(sig)) SEND('request', { via: via, method: m, url: abs, body: body ? nslice(String(body), 0, 300) : '' });
      var qi = abs.indexOf('?');
      var path = qi < 0 ? abs : nslice(abs, 0, qi);
      var hits = taintHitsPath(path).filter(function (h) { return isDirectSourceKind(h.kind); });
      if (hits.length && once('C|' + m + '|' + nslice(abs, 0, 300))) {
        SEND('cspt', { via: via, method: m, url: abs, path: path, hits: hits, stack: stack(2) });
      }
    } catch (e) {}
  }

  function respSource(text, url) {
    if (!CFG.captureResponses) return;
    try {
      if (typeof text !== 'string' || !text || text.length > 262144) return;
      var t = ntrim(text);
      if (t.charAt(0) !== '{' && t.charAt(0) !== '[') return;
      var data = JSON.parse(t);
      var n = 0;
      (function walk(v, p) {
        if (n >= 40) return;
        if (typeof v === 'string') { if (v.length >= 3 && v.length <= 2000) { n++; source('response', p || 'value', v, { via: 'json' }); } return; }
        if (v && typeof v === 'object') {
          for (var k in v) {
            if (!Object.prototype.hasOwnProperty.call(v, k)) continue;
            walk(v[k], p ? p + '.' + k : k);
            if (n >= 40) return;
          }
        }
      })(data, '');
    } catch (e) {}
  }

  /* ---------- canary injection helpers ---------- */
  function canaryFor(key) {
    var k = String(key);
    if (isParamBlocked(k)) return undefined;
    return CANARY.get(k);
  }

  function parsePairs(str) {
    var q = String(str || '').replace(/^[?#]/, '');
    if (!q) return [];
    return q.split('&').filter(Boolean).map(function (pair) {
      var i = pair.indexOf('=');
      var k = i < 0 ? pair : pair.slice(0, i);
      var v = i < 0 ? '' : pair.slice(i + 1);
      try { k = decodeURIComponent(k.replace(/\+/g, ' ')); } catch (e) {}
      try { v = decodeURIComponent(v.replace(/\+/g, ' ')); } catch (e) {}
      return [k, v];
    }).filter(function (p) { return !!p[0]; });
  }

  function applyCanary(str, prefix) {
    if (!CANARY.size) return str;
    var parts = String(str || '').replace(/^[?#]/, '').split('&').filter(Boolean);
    var have = Object.create(null);
    var out = parts.map(function (pair) {
      var i = pair.indexOf('=');
      var k = i < 0 ? pair : pair.slice(0, i);
      var dk = k;
      try { dk = decodeURIComponent(k.replace(/\+/g, ' ')); } catch (e) {}
      have[dk] = 1;
      var m = canaryFor(dk);
      return m ? encodeURIComponent(dk) + '=' + m : pair;
    });
    CANARY.forEach(function (m, k) { if (!have[k]) out.push(encodeURIComponent(k) + '=' + m); });
    return prefix + out.join('&');
  }

  /* ---------- location ---------- */
  function wrapGetter(proto, prop, fn) {
    try {
      var d = Object.getOwnPropertyDescriptor(proto, prop);
      if (!d || typeof d.get !== 'function' || !d.configurable) return false;
      Object.defineProperty(proto, prop, {
        configurable: true, enumerable: d.enumerable,
        get: function () { return fn(d.get.call(this)); },
        set: d.set
      });
      return true;
    } catch (e) { return false; }
  }

  function wrapSetter(proto, prop, fn) {
    try {
      var d = Object.getOwnPropertyDescriptor(proto, prop);
      if (!d || typeof d.set !== 'function' || !d.configurable) return false;
      Object.defineProperty(proto, prop, {
        configurable: true, enumerable: d.enumerable,
        get: d.get,
        set: function (v) { fn.call(this, v); return d.set.call(this, v); }
      });
      return true;
    } catch (e) { return false; }
  }

  try {
    var LocProto = (typeof Location !== 'undefined') ? Location.prototype : null;
    if (LocProto) {
      wrapGetter(LocProto, 'search', function (raw) {
        var pairs = parsePairs(raw);
        for (var i = 0; i < pairs.length; i++) source('query', pairs[i][0], pairs[i][1]);
        if (!once('U|search|' + raw)) SEND('source', { kind: 'url', key: 'search', value: raw, stack: '' });
        return applyCanary(raw, '?');
      });
      wrapGetter(LocProto, 'hash', function (raw) {
        var pairs = parsePairs(raw);
        for (var i = 0; i < pairs.length; i++) source('hash', pairs[i][0], pairs[i][1]);
        if (!once('U|hash|' + raw)) SEND('source', { kind: 'url', key: 'hash', value: raw, stack: '' });
        return applyCanary(raw, '#');
      });
      wrapGetter(LocProto, 'pathname', function (raw) {
        if (!once('U|path|' + raw)) SEND('source', { kind: 'url', key: 'pathname', value: String(raw), stack: '' });
        try {
          String(raw).split('/').forEach(function (seg, i) {
            if (!seg || seg.length < 2 || seg.length > 64 || i > 12) return;
            source('path', 'pathSegment', seg, { segment: i });
          });
        } catch (e) {}
        return raw;
      });
      wrapGetter(LocProto, 'href', function (raw) {
        if (!once('U|href|' + raw)) SEND('source', { kind: 'url', key: 'href', value: String(raw), stack: '' });
        return raw;
      });
    }
  } catch (e) {}

  /* ---------- URLSearchParams ---------- */
  try {
    var USP = G.URLSearchParams;
    if (USP) {
      var P = USP.prototype;
      var oGet = P.get, oGetAll = P.getAll, oHas = P.has, oForEach = P.forEach, oEntries = P.entries;
      // Remember whether an instance was built from the search or the hash:
      // new URLSearchParams(location.hash.slice(1)) must be labelled 'hash',
      // not 'query', or execution probing puts the payload in the wrong place.
      var uspKind = (typeof WeakMap === 'function') ? new WeakMap() : null;
      function uspSourceKind(inst) {
        try { return (uspKind && uspKind.get(inst)) || 'query'; } catch (e) { return 'query'; }
      }
      function uspDetectKind(raw) {
        try {
          if (typeof raw !== 'string') return 'query';
          var hs = String(location.hash || '');
          var hs1 = hs.charAt(0) === '#' ? hs.slice(1) : hs;
          var ss = String(location.search || '');
          var ss1 = ss.charAt(0) === '?' ? ss.slice(1) : ss;
          if (hs1 && (raw === hs || raw === hs1)) return 'hash';
        } catch (e) {}
        return 'query';
      }

      P.get = function (k) {
        var key = String(k);
        var kind = uspSourceKind(this);
        var m = canaryFor(key);
        if (m) { source(kind, key, m, { absent: !oHas.call(this, k) }); return m; }
        var v = oGet.call(this, k);
        if (v == null) { source(kind, key, '', { absent: true }); return v; }
        source(kind, key, v);
        return v;
      };
      P.getAll = function (k) {
        var key = String(k);
        var kind = uspSourceKind(this);
        var m = canaryFor(key);
        if (m) { source(kind, key, m); return [m]; }
        var arr = oGetAll.call(this, k);
        if (arr && arr.length) source(kind, key, arr.join(','));
        return arr;
      };
      P.has = function (k) {
        var key = String(k);
        if (canaryFor(key)) return true;
        var r = oHas.call(this, k);
        source(uspSourceKind(this), key, r ? '1' : '', { probe: 'has' });
        return r;
      };
      P.forEach = function (cb, thisArg) {
        var self = this;
        var kind = uspSourceKind(this);
        return oForEach.call(this, function (v, k) {
          source(kind, String(k), v);
          var m = canaryFor(k);
          return cb.call(thisArg, m || v, k, self);
        }, thisArg);
      };
      P.entries = function () {
        var it = oEntries.call(this);
        var self = this;
        var kind = uspSourceKind(this);
        return {
          next: function () {
            var r = it.next();
            if (r.done) return r;
            source(kind, String(r.value[0]), r.value[1]);
            var m = canaryFor(r.value[0]);
            return { done: false, value: [r.value[0], m || r.value[1]] };
          },
          [Symbol.iterator]: function () { return this; }
        };
      };
      P[Symbol.iterator] = P.entries;

      G.URLSearchParams = new Proxy(USP, {
        construct: function (target, args) {
          var inst = Reflect.construct(target, args);
          var kind = 'query';
          try {
            var raw = (args && args.length) ? args[0] : null;
            if (typeof raw === 'string') kind = uspDetectKind(raw);
            if (uspKind) uspKind.set(inst, kind);
          } catch (e) {}
          try {
            var n = 0;
            inst.forEach(function (v, k) { if (n++ < 300) source(kind, String(k), v, { via: 'ctor' }); });
          } catch (e) {}
          return inst;
        }
      });
    }
  } catch (e) {}

  /* ---------- history / router ---------- */
  try {
    var HP = History.prototype;
    ['pushState', 'replaceState'].forEach(function (m) {
      var orig = HP[m];
      HP[m] = function (state, title, url) {
        try {
          if (url != null) source('router', 'url', String(url));
          if (state != null) source('router', 'state', safeJson(state).slice(0, 500));
        } catch (e) {}
        var r = orig.apply(this, arguments);
        try { SEND('nav', { url: String(location.href), via: m, top: IS_TOP }); } catch (e) {}
        try { registerPathSources(); } catch (e) {}
        return r;
      };
    });
    try {
      G.addEventListener('hashchange', function () {
        try { SEND('nav', { url: String(location.href), via: 'hashchange', top: IS_TOP }); } catch (e) {}
        try { registerPathSources(); } catch (e) {}
      });
    } catch (e) {}
    wrapGetter(HP, 'state', function (v) {
      if (v != null) source('router', 'state', safeJson(v).slice(0, 500));
      return v;
    });
  } catch (e) {}

  /* ---------- document sources (main frame only) ---------- */
  if (!IS_WORKER) {
    registerPathSources();
    try { wrapGetter(Document.prototype, 'referrer', function (v) { if (v) source('referrer', 'document.referrer', String(v)); return v; }); } catch (e) {}
    try { wrapGetter(Document.prototype, 'URL', function (v) { source('url', 'document.URL', String(v)); return v; }); } catch (e) {}
    try {
      wrapGetter(Document.prototype, 'cookie', function (v) {
        if (v) {
          source('cookie', 'document.cookie', String(v));
          String(v).split(';').forEach(function (p) {
            var i = p.indexOf('=');
            if (i > 0) source('cookie', p.slice(0, i).trim(), p.slice(i + 1).trim());
          });
        }
        return v;
      });
    } catch (e) {}

    /* window.name (classic cross-page DOM XSS source) */
    try {
      wrapGetter(G, 'name', function (v) { if (v) source('window.name', 'name', String(v)); return v; });
      wrapSetter(G, 'name', function (v) { try { source('window.name', 'name', String(v)); } catch (e) {} });
    } catch (e) {}

    /* postMessage send */
    try {
      var oPost = Window.prototype.postMessage;
      Window.prototype.postMessage = function (msg, origin, transfer) {
        try { source('postmsg-out', 'data', typeof msg === 'string' ? msg : safeJson(msg).slice(0, 500), { targetOrigin: String(origin || '') }); } catch (e) {}
        return oPost.apply(this, arguments);
      };
    } catch (e) {}
  }

  /* ---------- storage ---------- */
  try {
    if (typeof Storage !== 'undefined') {
      var oItem = Storage.prototype.getItem;
      Storage.prototype.getItem = function (k) {
        var key = String(k);
        var m = canaryFor(key);
        if (m) { source('storage', key, m); return m; }
        var v = oItem.call(this, k);
        if (v != null) source('storage', key, v);
        else source('storage', key, '', { absent: true });
        return v;
      };
    }
  } catch (e) {}

  /* ---------- listeners + message wrapping ---------- */
  try {
    var oAdd = EventTarget.prototype.addEventListener;
    var oRemove = EventTarget.prototype.removeEventListener;
    var wrappedFns = new WeakMap();

    function targetName(t) {
      try {
        if (t === G) return 'window';
        if (!IS_WORKER && t === document) return 'document';
        if (!IS_WORKER && t && t.nodeName) return String(t.nodeName).toLowerCase() + (t.id ? '#' + t.id : '');
        if (t && t.constructor && t.constructor.name) return t.constructor.name;
      } catch (e) {}
      return 'other';
    }

    EventTarget.prototype.addEventListener = function (type, fn, opts) {
      try {
        var ev = String(type);
        var isMessage = ev === 'message' || ev === 'messageerror';
        var src = '';
        try { src = typeof fn === 'function' ? Function.prototype.toString.call(fn).slice(0, 800) : String(fn).slice(0, 200); } catch (e) {}
        if (once('L|' + ev + '|' + src.slice(0, 200) + '|' + (location.pathname || ''))) {
          SEND('listener', { event: ev, handler: src, target: targetName(this), stack: stack(1) });
        }
        if (isMessage) {
          if (typeof fn === 'function') {
            var origFn = fn;
            var w = function (e) {
              try {
                var d = e && e.data;
                source('postmessage', 'data', typeof d === 'string' ? d : safeJson(d).slice(0, 800), { origin: (e && e.origin) || '' });
                SEND('postmsg-in', {
                  origin: (e && e.origin) || '',
                  preview: (typeof d === 'string' ? d : safeJson(d)).slice(0, 200),
                  len: typeof d === 'string' ? d.length : -1,
                  stack: stack(1)
                });
              } catch (err) {}
              return origFn.apply(this, arguments);
            };
            wrappedFns.set(origFn, w);
            fn = w;
          } else if (fn && typeof fn === 'object' && typeof fn.handleEvent === 'function') {
            var origHandle = fn.handleEvent;
            var obj = Object.create(fn);
            obj.handleEvent = function (e) { try { source('postmessage', 'data', safeJson(e && e.data).slice(0, 800)); } catch (err) {} return origHandle.apply(this, arguments); };
            fn = obj;
          }
        }
      } catch (e) {}
      return oAdd.call(this, type, fn, opts);
    };

    EventTarget.prototype.removeEventListener = function (type, fn, opts) {
      try { if (typeof fn === 'function' && wrappedFns.has(fn)) fn = wrappedFns.get(fn); } catch (e) {}
      return oRemove.call(this, type, fn, opts);
    };
  } catch (e) {}

  /* ---------- transform tracking ---------- */
  var arrTags = (typeof WeakMap === 'function') ? new WeakMap() : null;
  function tagArray(arr, marker) { try { if (arrTags && arr && typeof arr === 'object' && marker) arrTags.set(arr, marker); } catch (e) {} }
  function tagOf(arr) { try { return (arrTags && arr) ? arrTags.get(arr) : undefined; } catch (e) { return undefined; } }
  try {
    ['encodeURIComponent', 'encodeURI', 'btoa', 'atob'].forEach(function (fnName) {
      var orig = G[fnName];
      if (typeof orig !== 'function') return;
      G[fnName] = function (s) {
        var input = typeof s === 'string' ? s : '';
        var out = orig.apply(this, arguments);
        try { addVariant(input, out); } catch (e) {}
        return out;
      };
    });
    var sp = String.prototype;
    ['slice', 'substring', 'substr', 'toLowerCase', 'toUpperCase', 'trim', 'concat', 'replace', 'replaceAll', 'padStart', 'padEnd'].forEach(function (m) {
      var orig = sp[m];
      if (typeof orig !== 'function') return;
      sp[m] = function () {
        var out = orig.apply(this, arguments);
        try { addVariant(String(this), out); } catch (e) {}
        return out;
      };
    });

    // split/reverse/join and split/map/join decoding chains
    try {
      if (arrTags && markers.size) {
        var oSplit = sp.split;
        sp.split = function (sep, limit) {
          var selfStr = String(this);
          var out = oSplit.apply(this, arguments);
          try { if (markers.has(selfStr)) tagArray(out, selfStr); } catch (e) {}
          return out;
        };
        var ap = Array.prototype;
        ['map', 'filter', 'slice', 'concat', 'reverse', 'sort', 'fill', 'splice'].forEach(function (m) {
          var orig = ap[m];
          if (typeof orig !== 'function') return;
          ap[m] = function () {
            var mtag = tagOf(this);
            var out = orig.apply(this, arguments);
            try { if (mtag) tagArray(out, mtag); } catch (e) {}
            return out;
          };
        });
        var oJoin = ap.join;
        ap.join = function (sep) {
          var out = oJoin.apply(this, arguments);
          try {
            var mtag = tagOf(this);
            if (mtag && out !== mtag && out.indexOf(mtag) === -1 && !variants.has(out) && out.length < 200) {
              variants.set(out, mtag);
            }
          } catch (e) {}
          return out;
        };
      }
    } catch (e) {}
  } catch (e) {}

  if (!IS_WORKER) {
    /* ---------- HTML / JS sinks ---------- */
    try { wrapSetter(Element.prototype, 'innerHTML', function (v) { sink('innerHTML', v); }); } catch (e) {}
    try { wrapSetter(Element.prototype, 'outerHTML', function (v) { sink('outerHTML', v); }); } catch (e) {}
    try { if (G.ShadowRoot) wrapSetter(G.ShadowRoot.prototype, 'innerHTML', function (v) { sink('innerHTML (shadow root)', v); }); } catch (e) {}
    try {
      if (typeof Range !== 'undefined') {
        var oCCF = Range.prototype.createContextualFragment;
        if (typeof oCCF === 'function') Range.prototype.createContextualFragment = function (html) { sink('Range.createContextualFragment', html); return oCCF.apply(this, arguments); };
      }
    } catch (e) {}
    try {
      if (typeof Node !== 'undefined' && typeof HTMLScriptElement !== 'undefined') {
        var nodeText = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent');
        if (nodeText && nodeText.set) {
          Object.defineProperty(HTMLScriptElement.prototype, 'textContent', {
            configurable: true, enumerable: false, get: nodeText.get,
            set: function (v) { try { sink('script.textContent', v); } catch (e) {} return nodeText.set.call(this, v); }
          });
          var scriptText = Object.getOwnPropertyDescriptor(HTMLScriptElement.prototype, 'text');
          if (scriptText && scriptText.set) {
            Object.defineProperty(HTMLScriptElement.prototype, 'text', {
              configurable: true, enumerable: false, get: scriptText.get,
              set: function (v) { try { sink('script.text', v); } catch (e) {} return scriptText.set.call(this, v); }
            });
          }
        }
      }
    } catch (e) {}
    try {
      var oIAH = Element.prototype.insertAdjacentHTML;
      Element.prototype.insertAdjacentHTML = function (pos, html) { sink('insertAdjacentHTML', html, String(pos)); return oIAH.apply(this, arguments); };
    } catch (e) {}
    try {
      ['write', 'writeln'].forEach(function (m) {
        var o = Document.prototype[m];
        Document.prototype[m] = function () {
          try { for (var i = 0; i < arguments.length; i++) sink('document.' + m, arguments[i]); } catch (e) {}
          return o.apply(this, arguments);
        };
      });
    } catch (e) {}

    try {
      var oSA = Element.prototype.setAttribute;
      Element.prototype.setAttribute = function (name, value) {
        try {
          var n = String(name).toLowerCase();
          var watched = (n.slice(0, 2) === 'on') || n === 'href' || n === 'src' || n === 'srcdoc' || n === 'action' || n === 'formaction' || n === 'style';
          if (watched) sink('setAttribute:' + n, value);
        } catch (e) {}
        return oSA.apply(this, arguments);
      };
    } catch (e) {}

    try {
      [['HTMLScriptElement', 'src'], ['HTMLIFrameElement', 'src'], ['HTMLIFrameElement', 'srcdoc'], ['HTMLEmbedElement', 'src'], ['HTMLObjectElement', 'data'], ['HTMLAnchorElement', 'href'], ['HTMLFormElement', 'action']].forEach(function (pair) {
        var ctor = G[pair[0]];
        if (!ctor) return;
        wrapSetter(ctor.prototype, pair[1], function (v) { sink(pair[0].replace('HTML', '').replace('Element', '').toLowerCase() + '.' + pair[1], v); });
      });
    } catch (e) {}

    try {
      var oOpen = G.open;
      if (typeof oOpen === 'function') G.open = function (u) { sink('window.open', u == null ? '' : String(u)); return oOpen.apply(this, arguments); };
    } catch (e) {}
  }

  try {
    if (typeof Location !== 'undefined') {
      // Chromium exposes href/assign/replace as own, non-configurable properties
      // of every Location instance (LegacyUnforgeable), so these prototype
      // wrappers are best-effort only. The collector's CDP
      // Page.frameScheduledNavigation handler is the real location sink hook.
      ['assign', 'replace'].forEach(function (m) {
        var o = Location.prototype[m];
        if (typeof o !== 'function') return;
        Location.prototype[m] = function (u) { sink('location.' + m, u == null ? '' : String(u)); return o.apply(this, arguments); };
      });
      wrapSetter(Location.prototype, 'href', function (v) { sink('location.href', v); });
    }
  } catch (e) {}

  try {
    if (typeof G.Function === 'function' && CFG.hookFunction !== false) {
      var NativeFunction = G.Function;
      G.Function = new Proxy(NativeFunction, {
        apply: function (t, thisArg, args) {
          try { if (args && args.length) sink('Function', String(args[args.length - 1]), 'Function() body'); } catch (e) {}
          return Reflect.apply(t, thisArg, args);
        },
        construct: function (t, args) {
          try { if (args && args.length) sink('Function', String(args[args.length - 1]), 'new Function() body'); } catch (e) {}
          return Reflect.construct(t, args);
        }
      });
    }
  } catch (e) {}

  try {
    if (CFG.hookEval !== false && typeof G.eval === 'function') {
      var oEval = G.eval;
      // NOTE: becomes an indirect eval (global scope). Behaviour change is
      // documented; disable via config hookEval=false if a site relies on
      // local-scope eval.
      G.eval = function (s) {
        try { if (typeof s === 'string') sink('eval', s); } catch (e) {}
        return oEval(s);
      };
    }
  } catch (e) {}

  try {
    ['setTimeout', 'setInterval'].forEach(function (m) {
      var o = G[m];
      if (typeof o !== 'function') return;
      G[m] = function (fn) {
        try { if (typeof fn === 'string') sink(m, fn); } catch (e) {}
        return o.apply(this, arguments);
      };
    });
  } catch (e) {}

  /* ---------- network: fetch / XHR / beacon ---------- */
  try {
    var oFetch = G.fetch;
    if (typeof oFetch === 'function') {
      G.fetch = function (input, init) {
        var url = '';
        var method = 'GET';
        try {
          if (typeof input === 'string') url = input;
          else if (input && input.url) { url = input.url; method = input.method || 'GET'; }
          if (init && init.method) method = init.method;
          reqSink('fetch', method, url, init && init.body);
        } catch (e) {}
        var p = oFetch.apply(this, arguments);
        try {
          p.then(function (res) {
            try {
              if (res && res.clone && CFG.captureResponses) {
                var ct = '';
                try { ct = res.headers.get('content-type') || ''; } catch (e) {}
                if (ct.indexOf('json') !== -1) res.clone().text().then(function (t) { respSource(t, url); }).catch(function () {});
              }
            } catch (e) {}
          }).catch(function () {});
        } catch (e) {}
        return p;
      };
    }
  } catch (e) {}

  try {
    if (typeof XMLHttpRequest !== 'undefined') {
      var XP = XMLHttpRequest.prototype;
      var oXO = XP.open, oXS = XP.send;
      XP.open = function (m, u) {
        try { this.__dh = { m: String(m).toUpperCase(), u: String(u) }; } catch (e) {}
        return oXO.apply(this, arguments);
      };
      XP.send = function (body) {
        try { if (this.__dh) reqSink('xhr', this.__dh.m, this.__dh.u, body); } catch (e) {}
        try {
          if (CFG.captureResponses) {
            var xhr = this;
            xhr.addEventListener('load', function () { try { respSource(xhr.responseText, xhr.responseURL); } catch (e) {} });
          }
        } catch (e) {}
        return oXS.apply(this, arguments);
      };
    }
  } catch (e) {}

  try {
    if (!IS_WORKER && navigator && typeof navigator.sendBeacon === 'function') {
      var oBeacon = navigator.sendBeacon.bind(navigator);
      navigator.sendBeacon = function (u, data) { reqSink('beacon', 'POST', u, typeof data === 'string' ? data : ''); return oBeacon(u, data); };
    }
  } catch (e) {}

  /* ---------- control surface ---------- */
  G.__dh = {
    v: V,
    blocked: false,
    update: function (cfg) {
      try {
        if (cfg && cfg.blockedParams && typeof cfg.blockedParams === 'object') {
          BLOCKED_PARAM_RULES = parseBlockedParamRules(cfg.blockedParams);
          recomputeBlockedParams();
        }
        if (cfg && Array.isArray(cfg.canary)) {
          CANARY.clear();
          (cfg.canary || []).forEach(function (c) {
            if (!c || !c.key || !c.marker || !isDirectSourceKind(c.kind) || isBlockedParamSource(c.kind, c.key)) return;
            markers.set(String(c.marker), { key: String(c.key), kind: String(c.kind || '') });
            if (c.kind === 'query' || c.kind === 'hash') CANARY.set(String(c.key), String(c.marker));
          });
        }
        pruneBlockedRegistry();
        if (cfg && Array.isArray(cfg.blocked)) BLOCKED = cfg.blocked.slice(0);
      } catch (e) {}
    },
    counts: function () { return { values: values.size, markers: markers.size, variants: variants.size, canary: CANARY.size, seen: seenCount }; }
  };

  SEND('hello', { title: IS_WORKER ? 'worker' : String(document.title || ''), origin: (function () { try { return location.origin; } catch (e) { return ''; } })(), worker: IS_WORKER, top: IS_TOP });
}

function build(cfg) {
  return '(' + pageHooks.toString() + ')(' + JSON.stringify(cfg) + ');';
}

module.exports = { build, pageHooks };
