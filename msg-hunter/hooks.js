'use strict';

/*
 * Page-world hooks for the postMessage hunter.
 *
 * Runs before page scripts. It observes:
 *   - message listeners (addEventListener + onmessage properties)
 *   - inbound message events (origin, source, full e.data tree flattened)
 *   - XSS sinks (HTML, JS, URL/attribute, navigation)
 *   - CSPT-shaped requests (fetch/XHR/beacon to a state-changing method)
 *
 * Only flows whose handler has no origin/source guard, or a weak guard, are
 * reported as interesting. Strong/medium guards are recorded separately.
 */

function pageHooks() {
  if (window.__mhInstalled) return;
  window.__mhInstalled = true;

  function send(type, data) {
    try {
      window.__mhSend(JSON.stringify({ type: type, data: data, url: String(location.href), t: Date.now() }));
    } catch (e) {}
  }

  function trunc(s, n) {
    s = String(s == null ? '' : s);
    return s.length > n ? s.slice(0, n) + '…' : s;
  }

  function safeJson(v) {
    try {
      var seen = [];
      return JSON.stringify(v, function (k, val) {
        if (typeof val === 'object' && val !== null) {
          if (seen.indexOf(val) !== -1) return '[circular]';
          if (seen.length > 60) return '[deep]';
          seen.push(val);
        }
        return val;
      });
    } catch (e) {
      try { return String(v); } catch (e2) { return ''; }
    }
  }

  function stack(skip) {
    try {
      return String(new Error().stack || '').split('\n').slice(1 + (skip || 0), 11 + (skip || 0)).join('\n');
    } catch (e) { return ''; }
  }

  /* ---------------- guard analysis ---------------- */

  function evidenceOf(src) {
    var m = String(src || '').match(/[^\n;{}]{0,80}(?:\.origin|\borigin\b|\.source|\bsource\b)[^\n;{}]{0,80}/);
    return m ? m[0].trim().slice(0, 200) : '';
  }

  function analyzeGuard(fn) {
    var src = '';
    try { src = Function.prototype.toString.call(fn); } catch (e) {}
    var g = { strength: 'none', origin: 'none', source: 'none', evidence: '', handler: trunc(src, 500) };
    if (!src) return g;

    var hasOrigin = /\borigin\b/.test(src);
    var hasSource = /\bsource\b/.test(src);

    // Exact literal allowlist/denylist: e.origin === "https://x"
    var exactMatch = src.match(/\.origin\s*(?:===|!==|==|!=)\s*(['"])([^'"]*)\1/);
    var originExact = !!exactMatch;
    if (exactMatch && (exactMatch[2] === '' || exactMatch[2] === 'null' || exactMatch[2] === '*')) {
      originExact = false;
    }
    // Reversed comparison: "https://x" === e.origin
    if (!originExact && /(['"])[^'"]+\1\s*(?:===|!==|==|!=)\s*(?:[A-Za-z_$][\w$]*\.)*origin\b/.test(src)) {
      originExact = true;
    }

    var originLoose = hasOrigin && !originExact && (
      /\.origin[^\n;]{0,60}(?:indexOf|includes|startsWith|endsWith|match|test)\s*\(/.test(src) ||
      /(?:indexOf|includes|startsWith|endsWith|match|test)\s*\([^\n;]{0,60}\.origin/.test(src) ||
      /\.origin[^\n;]{0,30}(?:&&|\|\|)/.test(src) ||
      /(?:!|\btypeof\s+)[^\n;]{0,30}\.origin/.test(src) ||
      /\borigin\b[^\n;]{0,30}(?:&&|\|\|)/.test(src)
    );

    var sourceSelf = /\.source\s*(?:===|!==|==|!=)\s*(?:window|self)\b/.test(src);
    var sourceOther = hasSource && !sourceSelf;

    // Weak origin checks that compare a substring can be satisfied by a
    // domain the attacker can register: origin.endsWith("target.com") passes
    // for "https://junktarget.com", indexOf("app.target.com") passes for
    // "https://app.target.com.attacker.test".
    var bypass = '';
    if (!originExact && hasOrigin) {
      var mEnd = src.match(/\.origin\s*\.\s*endsWith\s*\(\s*(['"])([^'"]+)\1\s*\)/);
      if (mEnd) {
        var tail = mEnd[2].replace(/^[a-z]+:\/\//i, '');
        bypass = 'http://mh' + tail;
      }
      if (!bypass) {
        var mInc = src.match(/\.origin\s*\.\s*(?:indexOf|includes|startsWith)\s*\(\s*(['"])([^'"]+)\1\s*\)/);
        if (!mInc) mInc = src.match(/(?:indexOf|includes|startsWith)\s*\(\s*(['"])([^'"]+)\1\s*\)\s*(?:===|!==|==|!=|>|<)?\s*[^;]*\.origin/);
        if (mInc) {
          var lit = mInc[2];
          if (/^https?:\/\//i.test(lit)) bypass = lit.replace(/\/+$/, '') + '.mh-attacker.test';
          else if (/^[a-z0-9.-]+$/i.test(lit)) bypass = 'https://' + lit + '.mh-attacker.test';
        }
      }
    }

    if (originExact) {
      g.strength = 'strong';
      g.origin = 'exact';
    } else if (hasOrigin) {
      g.strength = 'weak';
      g.origin = originLoose ? 'weak' : 'mentioned';
    } else if (sourceSelf) {
      g.strength = 'medium';
      g.source = 'self';
    } else if (sourceOther) {
      g.strength = 'weak';
      g.source = 'other';
    }

    if (bypass) g.bypassOrigin = bypass;
    g.evidence = evidenceOf(src);
    return g;
  }

  /* ---------------- message registry ---------------- */

  var msgSeq = 0;
  var messages = [];
  var msgById = {};
  var leaves = [];
  var currentGuard = null;
  var MAX_LEAVES = 800;
  var MAX_MESSAGE_LEAVES = 240;
  var MAX_LEAF_VALUE = 2000;
  var MIN_EXACT = 4;
  var MIN_SUBSTRING = 8;
  var TRIVIAL_VALUES = {
    'true': 1, 'false': 1, 'null': 1, 'undefined': 1, 'nan': 1,
    'about:blank': 1, 'about:blank#blocked': 1,
    'http:': 1, 'https:': 1, 'wss:': 1, 'javascript:': 1, 'data:': 1, 'blob:': 1, 'file:': 1, 'about:': 1
  };
  var seenEvents = (typeof WeakSet === 'function') ? new WeakSet() : null;

  function trivialLeaf(v) {
    var s = String(v == null ? '' : v).trim();
    if (s.length < MIN_EXACT) return true;
    if (TRIVIAL_VALUES[s.toLowerCase()]) return true;
    if (/^(?:https?|wss?|javascript|data|blob|file|about|chrome|mailto|tel):?(?:\/\/?)?$/i.test(s)) return true;
    if (/^-?\d{1,3}$/.test(s)) return true;
    return false;
  }

  function sourceKind(s) {
    try {
      if (s == null) return 'null';
      if (s === window) return 'self';
      if (s === parent && parent !== window) return 'parent';
      if (s === opener && opener) return 'opener';
      if (s === top && top !== window) return 'top';
    } catch (e) {}
    return 'external';
  }

  function flatten(value, path, out, depth) {
    if (out.length >= MAX_MESSAGE_LEAVES || depth > 6) return;
    if (value == null) return;
    var t = typeof value;
    if (t === 'string') {
      if (value.length >= 2 && value.length <= MAX_LEAF_VALUE) out.push({ path: path, value: value });
      // Handlers often receive a JSON string. Flatten the parsed form too so
      // leaves like e.data.data.evalString exist, not just the whole blob.
      if (value.length >= 2 && value.length <= 20000 && (value.charAt(0) === '{' || value.charAt(0) === '[')) {
        try {
          var parsed = JSON.parse(value);
          if (parsed && typeof parsed === 'object') flatten(parsed, path, out, depth + 1);
        } catch (e) {}
      }
      return;
    }
    if (t === 'number' || t === 'boolean' || t === 'bigint') {
      out.push({ path: path, value: String(value) });
      return;
    }
    if (Array.isArray(value)) {
      var n = Math.min(value.length, 30);
      for (var i = 0; i < n; i++) flatten(value[i], path + '[' + i + ']', out, depth + 1);
      return;
    }
    if (t === 'object') {
      var keys;
      try { keys = Object.keys(value); } catch (e) { return; }
      for (var j = 0; j < keys.length && j < 50; j++) {
        var k = keys[j];
        var p = path + (/^[A-Za-z_$][\w$]*$/.test(k) ? '.' + k : '[' + JSON.stringify(k) + ']');
        try { flatten(value[k], p, out, depth + 1); } catch (e) {}
      }
    }
  }

  function observeMessage(e, guard) {
    if (!e) return;
    if (seenEvents) {
      if (seenEvents.has(e)) return;
      seenEvents.add(e);
    }
    var data;
    try { data = e.data; } catch (err) { return; }
    var id = ++msgSeq;
    var origin = '';
    try { origin = (e.origin == null ? '' : String(e.origin)); } catch (err) {}
    var kind = sourceKind(e.source);
    var preview = trunc(typeof data === 'string' ? data : safeJson(data), 240);
    var g = guard || { strength: 'none', origin: 'none', source: 'none', evidence: '' };

    var msg = { id: id, origin: origin, sourceKind: kind, dataType: (data === null ? 'null' : typeof data), preview: preview, guard: g, leaves: [] };
    var out = [];
    flatten(data, 'e.data', out, 0);
    for (var i = 0; i < out.length; i++) {
      var leaf = { path: out[i].path, value: out[i].value, msgId: id };
      leaves.push(leaf);
      msg.leaves.push({ path: leaf.path, value: trunc(leaf.value, 300) });
    }
    if (leaves.length > MAX_LEAVES) leaves.splice(0, leaves.length - MAX_LEAVES);
    messages.push(msg);
    msgById[id] = msg;
    if (messages.length > 100) {
      var old = messages.shift();
      if (old) delete msgById[old.id];
    }

    send('message', {
      id: id,
      origin: origin,
      sourceKind: kind,
      dataType: msg.dataType,
      preview: preview,
      guard: g,
      leaves: msg.leaves,
      at: Date.now()
    });
  }

  function pathRank(p) {
    var x = 0;
    if (/evalString|script/i.test(p)) x += 20;
    if (/\.data\./.test(p)) x += 6;
    x += Math.min(8, String(p).split('.').length);
    return x;
  }

  function matches(value) {
    var out = [];
    var seen = {};
    var val = String(value == null ? '' : value);
    for (var i = leaves.length - 1; i >= 0 && out.length < 24; i--) {
      var l = leaves[i];
      if (!l.value || seen[l.path]) continue;
      var lv = String(l.value);
      if (trivialLeaf(lv)) continue;
      var exact = (val === lv);
      // Only full containment of a meaningful leaf. Reverse containment
      // (fixed sink value is a prefix of a larger leaf) and short leaves such
      // as "https:" or "about:blank" matched unrelated app activity.
      var sub = !exact && lv.length >= MIN_SUBSTRING && val.indexOf(lv) !== -1;
      if (exact || sub) {
        seen[l.path] = 1;
        out.push({ path: l.path, value: trunc(lv, 300), exact: exact, msgId: l.msgId });
      }
    }
    // Identical probe payloads appear in many fields. Prefer the deepest /
    // sink-named path so the reported source is the meaningful one.
    out.sort(function (a, b) {
      return (b.exact ? 1 : 0) - (a.exact ? 1 : 0) ||
        (pathRank(b.path) - pathRank(a.path)) ||
        (b.value.length - a.value.length);
    });
    return out.slice(0, 8);
  }

  function guardForHits(hits) {
    if (currentGuard) return currentGuard;
    for (var i = 0; i < hits.length; i++) {
      var m = msgById[hits[i].msgId];
      if (m && m.guard) return m.guard;
    }
    return { strength: 'none', origin: 'none', source: 'none', evidence: '' };
  }

  function sink(kind, value, detail) {
    try {
      if (value == null) return;
      var s = (typeof value === 'string') ? value : String(value);
      if (!s || s.length > 100000) return;
      var hits = matches(s);
      if (!hits.length) return;
      var g = guardForHits(hits);
      send('sink', {
        sink: kind,
        detail: detail || '',
        value: trunc(s, 600),
        hits: hits,
        guard: g,
        stack: stack(2)
      });
    } catch (e) {}
  }

  /* ---------------- listener hooks ---------------- */

  var wrappedFns = (typeof WeakMap === 'function') ? new WeakMap() : null;

  function targetName(t) {
    try {
      if (t === window) return 'window';
      if (t === document) return 'document';
      if (t && t.nodeName) return String(t.nodeName).toLowerCase() + (t.id ? '#' + t.id : '');
      if (t && t.constructor && t.constructor.name) return t.constructor.name;
    } catch (e) {}
    return 'other';
  }

  /* ---------------- dynamic field capture ---------------- */

  // Static regexes miss `const { type, target } = e.data` and computed keys
  // like `d['target' + 'Url']`. During a tagged probe we replace e.data with a
  // recording Proxy: every property the handler actually reads is reported.
  // JSON-string transports are covered by wrapping JSON.parse.
  var activeCapture = null;
  try { window.__mhReads = window.__mhReads || []; } catch (e) {}

  var MISSING_SKIP = /^(constructor|__proto__|prototype|toString|valueOf|hasOwnProperty|isPrototypeOf|propertyIsEnumerable|toLocaleString|length|then|catch|finally|apply|call|bind|toJSON|inspect|nodeType|ownerDocument|defaultView|self|window|top|parent|frameElement|name|status|closed|opener)$/;

  function proxyData(value, prefix, cap) {
    if (!value || typeof value !== 'object') return value;
    var cacheKey = '$' + prefix;
    if (cap.cache[cacheKey]) return cap.cache[cacheKey];
    var p;
    try {
      p = new Proxy(value, {
        get: function (t, prop) {
          if (typeof prop !== 'string') return t[prop];
          var path = prefix ? prefix + '.' + prop : prop;
          if (path.indexOf('__mh') !== 0 && cap.paths.length < 80 && cap.paths.indexOf(path) === -1) {
            cap.paths.push(path);
          }
          if (!(prop in t)) {
            if (MISSING_SKIP.test(prop)) return t[prop];
            // Unset fields would otherwise navigate (`location = d[key]` ->
            // /undefined) or throw. An inert fragment keeps the document alive
            // while the read is recorded; it is still a valid URL value.
            return '#mh-missing';
          }
          var v;
          try { v = t[prop]; } catch (e) { return undefined; }
          if (typeof v === 'string') cap.lastString = path;
          if (v && typeof v === 'object') return proxyData(v, path, cap);
          return v;
        }
      });
    } catch (e) { return value; }
    cap.cache[cacheKey] = p;
    return p;
  }

  function beginCapture(e, tag) {
    var cap = { tag: String(tag || ''), paths: [], cache: {}, lastString: '', jsonPaths: {} };
    activeCapture = cap;
    if (!e) return cap;
    var orig;
    try { orig = e.data; } catch (err) { return cap; }
    if (!orig || typeof orig !== 'object') return cap;
    try {
      var root = proxyData(orig, '', cap);
      // Shadow the native getter on the instance; observers that read e.data
      // later still get the same recording view.
      Object.defineProperty(e, 'data', { configurable: true, get: function () { return root; } });
    } catch (err) {}
    return cap;
  }

  function endCapture(cap) {
    if (activeCapture === cap) activeCapture = null;
    if (!cap || !cap.paths.length) return;
    var rec = {
      tag: cap.tag, paths: cap.paths.slice(0, 40), at: Date.now(),
      url: String(location.href), json: Object.keys(cap.jsonPaths || {})
    };
    try {
      window.__mhReads.push(rec);
      if (window.__mhReads.length > 200) window.__mhReads.splice(0, 100);
    } catch (e) {}
    send('reads', rec);
  }

  try {
    var nativeParse = JSON.parse;
    JSON.parse = function (text, reviver) {
      var cap = activeCapture;
      var out;
      try {
        out = nativeParse.call(JSON, text, reviver);
      } catch (err) {
        // Nested JSON: the outer field held an unparseable canary during
        // discovery. Expose a permissive recording view keyed under that
        // field so the inner reads (`body.html`) are still learned. Routing
        // keys answer with the current tag so gates inside the nested
        // document pass.
        if (!cap || !cap.lastString) throw err;
        var prefix = cap.lastString;
        cap.jsonPaths[prefix] = 1;
        cap.lastString = '';
        var bare = String(cap.tag || '').replace(/#json$/, '');
        return new Proxy({}, {
          get: function (t, prop) {
            if (typeof prop !== 'string') return t[prop];
            if (prop in t) return t[prop];
            var path = prefix ? prefix + '.' + prop : prop;
            if (cap.paths.length < 80 && cap.paths.indexOf(path) === -1) cap.paths.push(path);
            if (MISSING_SKIP.test(prop)) return t[prop];
            if (/^(type|action|event|cmd|command|name|kind|op|method|eventType|messageType|msgType)$/i.test(prop)) return bare;
            return '#mh-missing';
          }
        });
      }
      if (cap && out && typeof out === 'object') {
        cap.jsonPaths[cap.lastString || ''] = 1;
        var root = proxyData(out, cap.lastString || '', cap);
        cap.lastString = '';
        return root;
      }
      return out;
    };
  } catch (e) {}

  function wrapListener(fn, guard) {
    var w = function (e) {
      try { observeMessage(e, guard); } catch (err) {}
      var prev = currentGuard;
      currentGuard = guard;
      var cap = null;
      try {
        var tag = window.__mhCapTag;
        if (tag) cap = beginCapture(e, tag);
      } catch (err) {}
      try { return fn.apply(this, arguments); }
      finally {
        currentGuard = prev;
        try { if (cap) endCapture(cap); } catch (err) {}
      }
    };
    if (wrappedFns) { try { wrappedFns.set(fn, w); } catch (e) {} }
    return w;
  }

  function wrapObjectListener(obj, guard) {
    if (typeof Proxy === 'function') {
      try {
        var p = new Proxy(obj, {
          get: function (t, prop) {
            if (prop === 'handleEvent' && typeof t.handleEvent === 'function') {
              return function (e) {
                try { observeMessage(e, guard); } catch (err) {}
                var prev = currentGuard;
                currentGuard = guard;
                try { return t.handleEvent.call(t, e); }
                finally { currentGuard = prev; }
              };
            }
            return t[prop];
          }
        });
        if (wrappedFns) { try { wrappedFns.set(obj, p); } catch (e) {} }
        return p;
      } catch (e) {}
    }
    return obj;
  }

  // String constants in the handler body: message-bus type names are often
  // inline literals ("app:inject_script"), useful as probe routing candidates.
  function sourceLiterals(src) {
    if (typeof src === 'function') {
      try { src = Function.prototype.toString.call(src); } catch (e) { src = ''; }
    }
    var out = [], seen = {};
    var re = /(['"])([^'"\\\r\n]{3,80})\1/g, m;
    while ((m = re.exec(String(src || ''))) && out.length < 30) {
      var v = m[2];
      if (!/[A-Za-z]/.test(v)) continue;
      if (!/[:._\-]|event|message|inject|init|cmd|action/i.test(v)) continue;
      if (seen[v]) continue;
      seen[v] = 1;
      out.push(v);
    }
    return out;
  }

  // Keys and gated values read from e.data. Real handlers check e.data.action
  // === "redirect", switch (e.data.cmd), etc.; the prober needs those to get
  // past the gate before the sink is reachable.
  function payloadHints(src) {
    src = String(src || '');
    var keys = [], eq = {}, neq = {}, num = {}, cases = [], paths = [], seen = {}, seenPath = {};
    var destructured = {}, dataLocals = {}, compared = [];
    function addKey(k) {
      k = String(k || '');
      if (!/^[A-Za-z_$][\w$]{0,40}$/.test(k)) return;
      if (/^(length|prototype|constructor|hasOwnProperty|toString|origin|data|then|catch)$/.test(k)) return;
      if (seen[k] || keys.length >= 30) return;
      seen[k] = 1; keys.push(k);
    }
    function addPath(p) {
      var parts = String(p || '').split('.').filter(Boolean);
      if (parts.length < 2 || parts.length > 5) return;
      if (parts[0] === 'data') return;
      if (!parts.every(function (x) { return /^[A-Za-z_$][\w$]*$/.test(x); })) return;
      // `data.type.replace(...)` and similar are method calls, not nested
      // containers. Treating them as paths turns the gate string into an
      // object and breaks the prefix check the payload must satisfy.
      if (parts.slice(1).some(function (x) {
        return /^(replace|replaceAll|split|slice|substring|substr|charAt|indexOf|lastIndexOf|startsWith|endsWith|includes|match|matchAll|test|trim|trimStart|trimEnd|toLowerCase|toUpperCase|toString|valueOf|concat|padStart|padEnd|repeat|search|then|catch)$/.test(x);
      })) return;
      var j = parts.join('.');
      if (seenPath[j] || paths.length >= 20) return;
      seenPath[j] = 1; paths.push(parts);
      addKey(parts[0]);
    }
    var m, re;

    re = /(?:^|[^\w$])data\.((?:[A-Za-z_$][\w$]*\.){1,4}[A-Za-z_$][\w$]*)/g;
    while ((m = re.exec(src))) addPath(m[1]);
    re = /\b(?:styles|params|options|config|payload|reqdata|initialconfig)\s*\.\s*((?:[A-Za-z_$][\w$]*\.){1,4}[A-Za-z_$][\w$]*)/gi;
    while ((m = re.exec(src))) addPath(m[1]);
    re = /\b(?:payload|params|msg|detail|d|i|t|r|n|event|mktoresponse|k)\s*\.\s*((?:[A-Za-z_$][\w$]*\.){1,4}[A-Za-z_$][\w$]*)/gi;
    while ((m = re.exec(src))) addPath(m[1]);

    re = /\.data\.([A-Za-z_$][\w$]*)/g;
    while ((m = re.exec(src))) addKey(m[1]);
    re = /\.data\[\s*(['"])([^'"]{1,40})\1\s*\]/g;
    while ((m = re.exec(src))) addKey(m[2]);
    re = /\b(?:data|payload|params|msg|detail|d|i|t|r|n|event|mktoresponse|k|styles)\s*\.\s*([A-Za-z_$][\w$]*)/gi;
    while ((m = re.exec(src))) addKey(m[1]);

    // Array/positional dispatch: var t = e.data[0]; if (t === 'a1').
    // There is no property name to gate, but the compared literal is still a
    // routing type the prober must try with the array transport.
    re = /\b([A-Za-z_$][\w$]*)\s*=\s*[A-Za-z_$][\w$]*\s*\.\s*data\s*\[/g;
    while ((m = re.exec(src))) dataLocals[m[1]] = 1;

    // Destructuring hides field names from `e.data.x` regexes:
    //   const { type, target } = e.data
    //   var { type: t, url: u } = e.data
    re = /\{([^{}]{1,200})\}\s*=\s*[A-Za-z_$][\w$]*\s*\.\s*data\b/g;
    while ((m = re.exec(src))) {
      m[1].split(',').forEach(function (part) {
        var bits = part.split(':');
        var prop = (bits[0] || '').trim();
        var local = (bits[1] || bits[0] || '').trim();
        prop = prop.replace(/\s*=.*$/, '').replace(/^\.\.\./, '').trim();
        local = local.replace(/\s*=.*$/, '').trim();
        if (!/^[A-Za-z_$][\w$]*$/.test(prop)) return;
        addKey(prop);
        if (/^[A-Za-z_$][\w$]*$/.test(local)) destructured[local] = prop;
      });
    }
    // Nested destructuring from a short local: const { type } = d
    re = /\{([^{}]{1,200})\}\s*=\s*(?:d|m|e|msg|message|data|payload|event|evt|body|obj)\s*;/g;
    while ((m = re.exec(src))) {
      m[1].split(',').forEach(function (part) {
        var bits = part.split(':');
        var prop = (bits[0] || '').trim().replace(/\s*=.*$/, '');
        var local = (bits[1] || bits[0] || '').trim().replace(/\s*=.*$/, '');
        if (!/^[A-Za-z_$][\w$]*$/.test(prop)) return;
        addKey(prop);
        if (/^[A-Za-z_$][\w$]*$/.test(local)) destructured[local] = prop;
      });
    }
    // Renamed locals hide nested paths: `const { meta: m } = e.data; m.html`.
    for (var dlocal in destructured) {
      var reAlias = new RegExp('\\b' + dlocal + '\\s*\\.\\s*((?:[A-Za-z_$][\\w$]*\\.){0,3}[A-Za-z_$][\\w$]*)', 'g');
      while ((m = reAlias.exec(src))) addPath(destructured[dlocal] + '.' + m[1]);
    }

    function isTypeLiteral(v) {
      return /^(undefined|null|true|false|object|string|number|boolean|function|symbol|bigint)$/i.test(String(v || ''));
    }
    function afterTypeof(index) {
      return /\btypeof\b[^;{}]{0,50}$/.test(src.slice(Math.max(0, index - 70), index));
    }

    re = /\b[A-Za-z_$][\w$]*\s*\.\s*([A-Za-z_$][\w$]*)\s*(===|==|!==|!=)\s*(['"])([^'"]{0,80})\3/g;
    while ((m = re.exec(src)) && Object.keys(eq).length < 20) {
      if (isTypeLiteral(m[4]) || afterTypeof(m.index)) continue;
      addKey(m[1]);
      if (!(m[1] in eq)) eq[m[1]] = m[4];
      if (m[2] === '!==' || m[2] === '!=') neq[m[1]] = 1;
    }
    // Destructured routing key: `const { type } = e.data; if (type === 'd1')`.
    // Map the local variable back to the property name before recording eq.
    re = /\b([A-Za-z_$][\w$]*)\s*(===|==|!==|!=)\s*(['"])([^'"]{0,80})\3/g;
    while ((m = re.exec(src)) && Object.keys(eq).length < 20) {
      var local = m[1];
      var prop = destructured[local] || (/^(type|action|event|cmd|command|name|kind|op|method|eventType|messageType|msgType)$/i.test(local) ? local : '');
      if (!prop) {
        if (dataLocals[local] && !isTypeLiteral(m[4]) && !afterTypeof(m.index) && compared.indexOf(m[4]) === -1) {
          compared.push(m[4]);
        }
        continue;
      }
      if (isTypeLiteral(m[4]) || afterTypeof(m.index)) continue;
      addKey(prop);
      if (!(prop in eq)) eq[prop] = m[4];
      if (m[2] === '!==' || m[2] === '!=') neq[prop] = 1;
    }
    re = /(['"])([^'"]{0,80})\1\s*(===|==|!==|!=)\s*[A-Za-z_$][\w$]*\s*\.\s*([A-Za-z_$][\w$]*)/g;
    while ((m = re.exec(src)) && Object.keys(eq).length < 20) {
      if (isTypeLiteral(m[2]) || afterTypeof(m.index)) continue;
      addKey(m[4]);
      if (!(m[4] in eq)) eq[m[4]] = m[2];
      if (m[3] === '!==' || m[3] === '!=') neq[m[4]] = 1;
    }

    // Numeric gates: `if (d.v < 2) return`. The element number itself is the
    // accepted threshold; equality operators keep the observed value.
    re = /\.\s*([A-Za-z_$][\w$]*)\s*(<=|>=|<|>)\s*(-?\d{1,6})/g;
    while ((m = re.exec(src))) {
      if (!seen[m[1]]) continue;
      var n = Number(m[3]);
      if (!isFinite(n)) continue;
      num[m[1]] = (m[2] === '>' || m[2] === '<') ? (m[2] === '>' ? n + 1 : n) : n;
    }
    re = /\b([A-Za-z_$][\w$]*)\s*(<=|>=|<|>)\s*(-?\d{1,6})/g;
    while ((m = re.exec(src))) {
      var nprop = destructured[m[1]] || (/^(type|action|event|cmd|command|name|kind|op|method|version|v)$/i.test(m[1]) ? m[1] : '');
      if (!nprop || !seen[nprop]) continue;
      var nn = Number(m[3]);
      if (!isFinite(nn)) continue;
      num[nprop] = (m[2] === '>' || m[2] === '<') ? (m[2] === '>' ? nn + 1 : nn) : nn;
    }

    // Boolean gates: `if (d.ready !== true) return`.
    re = /\.\s*([A-Za-z_$][\w$]*)\s*(===|==|!==|!=)\s*(true|false)\b/g;
    while ((m = re.exec(src))) {
      if (afterTypeof(m.index)) continue;
      addKey(m[1]);
      if (!(m[1] in eq)) eq[m[1]] = m[3] === 'true';
      if (m[2] === '!==' || m[2] === '!=') neq[m[1]] = 1;
    }
    re = /\b([A-Za-z_$][\w$]*)\s*(===|==|!==|!=)\s*(true|false)\b/g;
    while ((m = re.exec(src))) {
      var bprop = destructured[m[1]] || (/^(ready|enabled|ok|success|active|visible|flag)$/i.test(m[1]) ? m[1] : '');
      if (!bprop || !seen[bprop]) continue;
      if (!(bprop in eq)) eq[bprop] = m[3] === 'true';
      if (m[2] === '!==' || m[2] === '!=') neq[bprop] = 1;
    }

    re = /\bcase\s+(['"])([^'"]{1,60})\1\s*:/g;
    while ((m = re.exec(src)) && cases.length < 12) cases.push(m[2]);

    var rk = src.match(/\bswitch\s*\(\s*[A-Za-z_$][\w$]*\s*\.\s*(?:data\s*\.\s*)?([A-Za-z_$][\w$]*)\s*\)/);
    if (!rk) rk = src.match(/\.\s*([A-Za-z_$][\w$]*)\s*(?:===|==)\s*['"]/);
    if (!rk) {
      var rk2 = src.match(/\bswitch\s*\(\s*([A-Za-z_$][\w$]*)\s*\)/);
      if (rk2) rk = [null, destructured[rk2[1]] || rk2[1]];
    }
    var routeKey = rk ? rk[1] : '';
    if (routeKey && cases.length && !(routeKey in eq)) eq[routeKey] = cases[0];

    // Arbitrary method dispatch: Reveal[data.method].apply(Reveal, data.args)
    // or a local table: var fn = api[d.method]; fn(d.html).
    var dk = src.match(/\[[^\]]*\.\s*(method|action|cmd|type|name|command)\s*\]/);
    var dispatchKey = dk ? dk[1] : '';
    var dispatch = /\[[^\]]*(?:method|action|cmd|type|name)[^\]]*\]\s*(?:\.apply|\.call)\s*\(/.test(src) ||
      /\[[^\]]*(?:method|action|cmd|type|name)[^\]]*\]\s*\(/.test(src) ||
      !!dispatchKey;
    var dispatchValues = [];
    re = /(?:^|[{,;])\s*([A-Za-z_$][\w$]{1,30})\s*:\s*function\b/g;
    while ((m = re.exec(src)) && dispatchValues.length < 24) {
      if (/^(if|for|while|switch|catch|typeof|function|return|var|let|const|else|do|try)$/.test(m[1])) continue;
      if (dispatchValues.indexOf(m[1]) === -1) dispatchValues.push(m[1]);
    }
    return { keys: keys, eq: eq, neq: neq, num: num, cases: cases, paths: paths, routeKey: routeKey, dispatch: dispatch, dispatchKey: dispatchKey, dispatchValues: dispatchValues, compared: compared };
  }

  function listenerInfo(src) {
    var hints = payloadHints(src);
    var lits = sourceLiterals(src);
    function addLit(v) {
      if (typeof v !== 'string' || !v || lits.indexOf(v) !== -1 || lits.length >= 40) return;
      if (!/[A-Za-z]/.test(v)) return;
      lits.push(v);
    }
    for (var k in hints.eq) addLit(hints.eq[k]);
    for (var i = 0; i < hints.cases.length; i++) addLit(hints.cases[i]);
    for (var c = 0; c < (hints.compared || []).length; c++) addLit(hints.compared[c]);
    return { literals: lits, hints: hints };
  }

  var ET = window.EventTarget && window.EventTarget.prototype;
  if (ET && ET.addEventListener) {
    var oAdd = ET.addEventListener;
    var oRemove = ET.removeEventListener;
    ET.addEventListener = function (type, fn, opts) {
      try {
        var t = String(type);
        if (t === 'message' || t === 'messageerror') {
          if (typeof fn === 'function') {
            var g = analyzeGuard(fn);
            var inf = listenerInfo(Function.prototype.toString.call(fn));
            send('listener', { event: t, target: targetName(this), guard: g, literals: inf.literals, hints: inf.hints, at: Date.now() });
            fn = wrapListener(fn, g);
          } else if (fn && typeof fn.handleEvent === 'function') {
            var g2 = analyzeGuard(fn.handleEvent);
            var inf2 = listenerInfo(Function.prototype.toString.call(fn.handleEvent));
            send('listener', { event: t, target: targetName(this), guard: g2, object: true, literals: inf2.literals, hints: inf2.hints, at: Date.now() });
            fn = wrapObjectListener(fn, g2);
          }
        }
      } catch (e) {}
      return oAdd.call(this, type, fn, opts);
    };
    ET.removeEventListener = function (type, fn, opts) {
      try { if (typeof fn === 'function' && wrappedFns && wrappedFns.has(fn)) fn = wrappedFns.get(fn); } catch (e) {}
      return oRemove.call(this, type, fn, opts);
    };
  }

  // onmessage IDL property: window.onmessage = fn (also Worker/MessagePort/etc.)
  // The descriptor may live on the instance (Window) or on the prototype, so
  // resolve it per target instead of assuming window[ctor].prototype.
  var handlerPatched = {};
  function patchHandler(target, prop, label) {
    if (!target || handlerPatched[label]) return;
    var owner = null;
    var d = null;
    try { d = Object.getOwnPropertyDescriptor(target, prop); } catch (e) {}
    if (d && d.set && d.configurable) owner = target;
    if (!owner) {
      var proto = target.prototype;
      if (proto) {
        try { d = Object.getOwnPropertyDescriptor(proto, prop); } catch (e) {}
        if (d && d.set && d.configurable) owner = proto;
      }
    }
    if (!owner) return;
    try {
      Object.defineProperty(owner, prop, {
        configurable: true,
        enumerable: d.enumerable,
        get: d.get,
        set: function (fn) {
          try {
            if (typeof fn === 'function') {
              var g = analyzeGuard(fn);
              var inf = listenerInfo(Function.prototype.toString.call(fn));
              send('listener', { event: 'message', target: label, guard: g, property: true, literals: inf.literals, hints: inf.hints, at: Date.now() });
              fn = wrapListener(fn, g);
            }
          } catch (e) {}
          return d.set.call(this, fn);
        }
      });
      handlerPatched[label] = true;
    } catch (e) {}
  }

  patchHandler(window, 'onmessage', 'window.onmessage');
  patchHandler(window.Worker, 'onmessage', 'worker.onmessage');
  patchHandler(window.MessagePort, 'onmessage', 'port.onmessage');
  patchHandler(window.BroadcastChannel, 'onmessage', 'channel.onmessage');

  /* ---------------- sink hooks ---------------- */

  function wrapSetter(proto, prop, fn) {
    try {
      var d = Object.getOwnPropertyDescriptor(proto, prop);
      if (!d || !d.set || !d.configurable) return;
      Object.defineProperty(proto, prop, {
        configurable: true,
        enumerable: d.enumerable,
        get: d.get,
        set: function (v) {
          try { fn(v); } catch (e) {}
          return d.set.call(this, v);
        }
      });
    } catch (e) {}
  }

  try { wrapSetter(Element.prototype, 'innerHTML', function (v) { sink('innerHTML', v); }); } catch (e) {}
  try { wrapSetter(Element.prototype, 'outerHTML', function (v) { sink('outerHTML', v); }); } catch (e) {}
  try { if (window.ShadowRoot) wrapSetter(ShadowRoot.prototype, 'innerHTML', function (v) { sink('innerHTML (shadow root)', v); }); } catch (e) {}

  try {
    var oIAH = Element.prototype.insertAdjacentHTML;
    Element.prototype.insertAdjacentHTML = function (pos, html) {
      try { sink('insertAdjacentHTML', html, String(pos)); } catch (e) {}
      return oIAH.apply(this, arguments);
    };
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
    var oCCF = Range.prototype.createContextualFragment;
    if (typeof oCCF === 'function') {
      Range.prototype.createContextualFragment = function (html) {
        try { sink('Range.createContextualFragment', html); } catch (e) {}
        return oCCF.apply(this, arguments);
      };
    }
  } catch (e) {}

  try {
    ['text', 'textContent'].forEach(function (p) {
      var d = Object.getOwnPropertyDescriptor(HTMLScriptElement.prototype, p);
      if (!d || !d.set || !d.configurable) return;
      Object.defineProperty(HTMLScriptElement.prototype, p, {
        configurable: true,
        enumerable: d.enumerable,
        get: d.get,
        set: function (v) {
          try { sink('script.' + p, v); } catch (e) {}
          return d.set.call(this, v);
        }
      });
    });
  } catch (e) {}

  try {
    var oEval = window.eval;
    window.eval = function (s) {
      try { if (typeof s === 'string') sink('eval', s); } catch (e) {}
      return oEval.call(this, s);
    };
  } catch (e) {}

  try {
    ['setTimeout', 'setInterval'].forEach(function (m) {
      var o = window[m];
      if (typeof o !== 'function') return;
      window[m] = function (fn) {
        try { if (typeof fn === 'string') sink(m, fn); } catch (e) {}
        return o.apply(this, arguments);
      };
    });
  } catch (e) {}

  try {
    if (typeof window.Function === 'function') {
      var NativeFunction = window.Function;
      window.Function = new Proxy(NativeFunction, {
        apply: function (t, thisArg, args) {
          try { if (args && args.length) sink('Function', String(args[args.length - 1]), 'Function()'); } catch (e) {}
          return Reflect.apply(t, thisArg, args);
        },
        construct: function (t, args) {
          try { if (args && args.length) sink('Function', String(args[args.length - 1]), 'new Function()'); } catch (e) {}
          return Reflect.construct(t, args);
        }
      });
    }
  } catch (e) {}

  try {
    var oSA = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function (name, value) {
      try {
        var n = String(name).toLowerCase();
        if (n.slice(0, 2) === 'on' || n === 'href' || n === 'src' || n === 'srcdoc' || n === 'action' || n === 'formaction') {
          sink('setAttribute:' + n, value);
        }
      } catch (e) {}
      return oSA.apply(this, arguments);
    };
  } catch (e) {}

  try {
    [
      ['HTMLScriptElement', 'src'],
      ['HTMLIFrameElement', 'src'],
      ['HTMLIFrameElement', 'srcdoc'],
      ['HTMLEmbedElement', 'src'],
      ['HTMLObjectElement', 'data'],
      ['HTMLAnchorElement', 'href'],
      ['HTMLFormElement', 'action']
    ].forEach(function (pair) {
      var ctor = window[pair[0]];
      if (!ctor) return;
      wrapSetter(ctor.prototype, pair[1], function (v) {
        sink(pair[0].replace('HTML', '').replace('Element', '').toLowerCase() + '.' + pair[1], v);
      });
    });
  } catch (e) {}

  try {
    var oOpen = window.open;
    if (typeof oOpen === 'function') {
      window.open = function (u) {
        try { sink('window.open', u == null ? '' : String(u)); } catch (e) {}
        return oOpen.apply(this, arguments);
      };
    }
  } catch (e) {}

  try {
    if (typeof Location !== 'undefined') {
      ['assign', 'replace'].forEach(function (m) {
        var o = Location.prototype[m];
        if (typeof o !== 'function') return;
        Location.prototype[m] = function (u) {
          try { sink('location.' + m, u == null ? '' : String(u)); } catch (e) {}
          return o.apply(this, arguments);
        };
      });
    }
  } catch (e) {}

  /* ---------------- request hooks (CSPT candidates) ---------------- */

  function observeRequest(kind, method, url) {
    try {
      var m = String(method || 'GET').toUpperCase();
      if (m !== 'POST' && m !== 'PUT' && m !== 'PATCH' && m !== 'DELETE') return;
      var u = new URL(String(url), location.href);
      var hits = matches(u.pathname);
      if (!hits.length) return;
      send('request', {
        kind: kind,
        method: m,
        url: u.href,
        pathname: u.pathname,
        pathHits: hits,
        guard: guardForHits(hits),
        stack: stack(2)
      });
    } catch (e) {}
  }

  try {
    var oFetch = window.fetch;
    if (typeof oFetch === 'function') {
      window.fetch = function (input, init) {
        try {
          var url = (typeof input === 'string') ? input : (input && input.url);
          var method = (init && init.method) || (input && input.method) || 'GET';
          observeRequest('fetch', method, url);
        } catch (e) {}
        return oFetch.apply(this, arguments);
      };
    }
  } catch (e) {}

  try {
    var XP = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
    if (XP && XP.open && XP.send) {
      var oXOpen = XP.open;
      var oXSend = XP.send;
      var xmeta = (typeof WeakMap === 'function') ? new WeakMap() : null;
      XP.open = function (method, url) {
        try { if (xmeta) xmeta.set(this, { method: method, url: url }); } catch (e) {}
        return oXOpen.apply(this, arguments);
      };
      XP.send = function () {
        try {
          var m = xmeta && xmeta.get(this);
          if (m) observeRequest('xhr', m.method, m.url);
        } catch (e) {}
        return oXSend.apply(this, arguments);
      };
    }
  } catch (e) {}

  try {
    if (navigator.sendBeacon) {
      var oBeacon = navigator.sendBeacon;
      navigator.sendBeacon = function (url) {
        try { observeRequest('beacon', 'POST', url); } catch (e) {}
        return oBeacon.apply(this, arguments);
      };
    }
  } catch (e) {}
}

module.exports = { pageHooks };
