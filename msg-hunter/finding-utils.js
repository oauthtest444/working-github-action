'use strict';

/*
 * Shared finding helpers used by the SQLite store, the Discord notifier and
 * the panel server. The browser UI keeps its own copy of the payload builder
 * because it runs in the page, but the shapes must stay in sync.
 */

const crypto = require('crypto');

function isConfirmedFinding(f) {
  // A confirmed row carries the probe token that reached the sink argument
  // through the external channel. Self-probes and legacy rows are not trusted.
  return !!(f && f.executed && !f.selfExecuted &&
    typeof f.sinkValue === 'string' && f.sinkValue !== '');
}

function originOf(raw) {
  try { return new URL(String(raw)).origin; } catch (e) { return ''; }
}

function hostOf(raw) {
  try { return new URL(String(raw)).host; } catch (e) { return ''; }
}

function routeKeyOf(raw) {
  try {
    const u = new URL(String(raw));
    return u.origin + u.pathname + u.search + (u.hash || '');
  } catch (e) { return String(raw || ''); }
}

function displayUrl(raw) {
  try {
    const u = new URL(String(raw));
    const parts = [];
    u.searchParams.forEach(function (v, k) {
      parts.push(k + '=' + (/token|jwt|key|secret|session|auth|password|code/i.test(k) ? '<redacted>' : v));
    });
    return u.origin + u.pathname + (parts.length ? '?' + parts.join('&') : '') + (u.hash || '');
  } catch (e) { return String(raw || ''); }
}

function pocValue(f) {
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

function pocShape(f) {
  const rel = String((f && f.source) || 'e.data').replace(/^e\.data\.?/, '');
  const value = pocValue(f);
  let type = String((f && f.probeType) || '');
  if (!type && f && f.msgPreview) {
    try {
      const m = JSON.parse(f.msgPreview);
      if (m && typeof m.type === 'string') type = m.type;
    } catch (e) {}
  }
  if (!rel) return { payload: value, direct: true, fields: 'e.data' };
  if (rel === '[0]') return { payload: [value], direct: false, fields: 'e.data[0]' };
  const segs = rel.split('.').filter(Boolean);
  const payload = {};
  let cur = payload;
  for (let i = 0; i < segs.length; i++) {
    let seg = segs[i];
    let idx = null;
    const m = seg.match(/^([^\[]*)\[(\d+)\]$/);
    if (m) { seg = m[1]; idx = Number(m[2]); }
    if (i === segs.length - 1) {
      if (idx === null) cur[seg] = value;
      else { cur[seg] = []; cur[seg][idx] = value; }
    } else {
      cur[seg] = idx === null ? {} : [];
      cur = cur[seg];
    }
  }
  if (type && type !== 'message' && type !== 'raw') {
    const withType = Object.assign({ type: type }, payload);
    return { payload: withType, direct: false, fields: rel, type: type };
  }
  return { payload: payload, direct: false, fields: rel, type: type };
}

function payloadText(f) {
  const shape = pocShape(f || {});
  if (shape.direct && typeof shape.payload === 'string') return shape.payload;
  return JSON.stringify(shape.payload, null, 2);
}

function payloadMode(f) {
  const shape = pocShape(f || {});
  if (shape.direct && typeof shape.payload === 'string') return 'raw';
  return 'json';
}

function findingFingerprint(f) {
  const routeKey = routeKeyOf(f && f.route);
  const origin = originOf(f && f.route);
  const parts = [
    origin,
    routeKey,
    String((f && f.source) || ''),
    String((f && f.sink) || ''),
    String((f && f.probeType) || ''),
    String((f && f.probeChannel) || '')
  ];
  return crypto.createHash('sha1').update(parts.join('|')).digest('hex');
}

module.exports = {
  isConfirmedFinding,
  originOf,
  hostOf,
  routeKeyOf,
  displayUrl,
  pocValue,
  pocShape,
  payloadText,
  payloadMode,
  findingFingerprint
};
