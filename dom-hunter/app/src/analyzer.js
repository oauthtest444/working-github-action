'use strict';

const { isDirectSourceKind, isParamSourceKind } = require('./sourcekinds');
const { isParamBlocked } = require('./config');

function hitBlocked(cfg, url, hit) {
  return !!(cfg && hit && isParamSourceKind(hit.kind) && isParamBlocked(cfg, url, hit.key));
}

const HTML_SINKS = new Set(['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'innerHTML (shadow root)', 'Range.createContextualFragment', 'document.write', 'document.writeln']);
const JS_SINKS = new Set(['Function', 'eval', 'setTimeout', 'setInterval', 'script.textContent', 'script.text']);
const NAV_SINKS = new Set(['location.href', 'location.assign', 'location.replace', 'window.open']);

function isJavascriptUrl(value) {
  // Leading controls/whitespace are ignored by the URL parser, so
  // "  javascript:..." still executes. Only the scheme at position 0 counts.
  const s = String(value || '').replace(/^[\u0000-\u0020\u00a0]+/, '');
  return /^javascript:/i.test(s);
}

function classifyFlow(flow) {
  const s = String(flow.sink || '');
  const v = String(flow.value || '');
  if (HTML_SINKS.has(s)) return { type: 'DOM XSS', sev: 'high', note: 'User-influenced value written to an HTML parsing sink.' };
  if (JS_SINKS.has(s)) return { type: 'DOM XSS (script execution)', sev: 'high', note: 'String reached a JavaScript code-execution sink.' };
  if (s === 'iframe.srcdoc') return { type: 'DOM XSS (srcdoc)', sev: 'high', note: 'User-influenced value written to an iframe srcdoc.' };
  if (s.indexOf('setAttribute:') === 0) {
    const a = s.slice('setAttribute:'.length);
    if (a.indexOf('on') === 0) return { type: 'DOM XSS (inline event handler)', sev: 'high', note: 'Value written to an inline event handler attribute.' };
    if (a === 'srcdoc') return { type: 'DOM XSS (srcdoc)', sev: 'high', note: 'Value written to an iframe srcdoc.' };
    if (a === 'href' || a === 'action' || a === 'formaction') return { type: 'DOM XSS (URL attribute)', sev: 'medium', note: 'Value written to a URL attribute; javascript: execution depends on application behavior and is verified by the runtime probe.' };
    return { type: 'Attribute sink', sev: 'low', note: 'Value written to attribute "' + a + '".' };
  }
  if (s === 'anchor.href') {
    return { type: 'DOM XSS (URL attribute)', sev: 'medium', note: 'User-influenced href; a javascript: URL executes when the link is clicked. The runtime probe clicks it.' };
  }
  if (s === 'script.src') {
    return { type: 'DOM XSS (script src)', sev: 'medium', note: 'User-influenced script src; a data:/javascript: URL executes when the script loads.' };
  }
  if (NAV_SINKS.has(s)) {
    if (isJavascriptUrl(v)) {
      return { type: 'DOM XSS (location navigation)', sev: 'medium', note: 'User-influenced javascript: URL reached a navigation sink; the runtime probe verifies execution.' };
    }
    return { type: 'DOM navigation sink / open redirect', sev: 'medium', note: 'User-influenced value used for navigation. The probe also tries a javascript: URL to check for navigation XSS.' };
  }
  if (s.slice(-4) === '.src' || s.slice(-5) === '.data' || s.slice(-5) === '.href' || s.slice(-7) === '.action') {
    return { type: 'Resource URL injection', sev: 'medium', note: 'User-influenced value used as a resource URL.' };
  }
  return { type: 'Sink flow', sev: 'low', note: '' };
}

function confidenceOf(hit) {
  if (!hit) return 'low';
  if (hit.taint === 'marker' || hit.taint === 'variant' || hit.taint === 'driver-marker' || hit.taint === 'exact-segment') return 'high';
  if (hit.taint === 'exact' || hit.taint === 'nav-match') return 'medium';
  return 'low';
}

function analyze(page, baseUrl, cfg) {
  const findings = [];
  const seen = new Set();
  const route = baseUrl || page.url;

  function push(f) {
    const k = f.type + '|' + f.source + '|' + f.sink + '|' + f.route;
    if (seen.has(k)) return;
    seen.add(k);
    findings.push(f);
  }

  for (const flow of page.flows) {
    const cls = classifyFlow(flow);
    // Only directly user-controlled source kinds are tested/reported.
    const directHits = (flow.hits || []).filter((h) => isDirectSourceKind(h.kind) && !hitBlocked(cfg, route, h));
    const strong = directHits.filter((h) => h.taint !== 'substring');
    const weak = directHits.filter((h) => h.taint === 'substring');
    let hits = strong;
    if (!hits.length && weak.length && (cls.type === 'DOM XSS' || cls.type.indexOf('DOM XSS') === 0)) {
      if (String(flow.value || '').indexOf('<') !== -1) hits = weak;
    }
    if (!hits.length) continue;

    const hit = hits[0];
    const conf = confidenceOf(hit);
    const keys = Array.from(new Set(hits.map((h) => h.key))).join(', ');
    push({
      type: cls.type,
      severity: cls.sev,
      confidence: conf,
      source: keys,
      sink: flow.sink,
      detail: flow.detail || '',
      route: route,
      status: conf === 'high'
        ? 'Confirmed flow (runtime canary reached sink); JavaScript execution not verified'
        : 'Suspected flow (value match, weak confidence)',
      evidence: {
        value: String(flow.value || '').slice(0, 300),
        stack: flow.stack || '',
        taint: hit.taint,
        marker: hit.marker || ''
      },
      note: cls.note
    });
  }

  for (const c of page.cspt) {
    const mime = String(c.mime || '');
    // CSPT only counts when the value lands in an API path whose response is JSON.
    // HTML/non-API responses are not CSPT (they may be HTML injection instead).
    if (!/json/i.test(mime)) continue;
    // Only state-changing API calls: GET/HEAD/OPTIONS path reflection is read-only
    // and is not reported. Path segments and hash params are out of scope too —
    // only a URL query-parameter value counts.
    const method = String(c.method || 'GET').toUpperCase();
    if (method !== 'POST' && method !== 'PUT' && method !== 'PATCH' && method !== 'DELETE') continue;
    const strong = (c.hits || []).filter((h) => isDirectSourceKind(h.kind) && h.taint !== 'substring' && !hitBlocked(cfg, route, h));
    const queryHits = strong.filter((h) => String(h.kind || '') === 'query');
    if (!queryHits.length) continue;
    const hit = queryHits[0];
    push({
      type: 'CSPT (client-side path traversal)',
      severity: 'high',
      confidence: confidenceOf(hit),
      source: Array.from(new Set(queryHits.map((h) => h.key))).join(', '),
      sink: 'request path: ' + method,
      detail: c.url,
      route: route,
      status: 'Confirmed flow — URL query parameter reached a JSON API request path on a state-changing method; server-side impact not verified',
      evidence: {
        value: c.url,
        stack: c.stack || '',
        taint: hit.taint,
        marker: hit.marker || '',
        mime: mime
      },
      note: 'URL query parameter value was placed in the path of a ' + method +
        ' JSON API request. Test traversal impact against the server. Response Content-Type: ' + mime + '.'
    });
  }

  return findings;
}

module.exports = { analyze, classifyFlow };
