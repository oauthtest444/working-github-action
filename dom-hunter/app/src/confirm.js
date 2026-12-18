'use strict';

// Shared confirmation rules for DOM Hunter findings.
//
// DOM XSS is confirmed only when the execution probe observed JavaScript
// execution. CSPT is confirmed only when a runtime canary marker (not a weak
// static value match) actually reached the path of a state-changing API
// request. Unverified flow observations are never confirmed findings.

function isConfirmedCspt(f) {
  if (!f || String(f.type || '').indexOf('CSPT') !== 0) return false;
  const ev = f.evidence || {};
  const taint = String(ev.taint || '');
  const marker = String(ev.marker || '');
  if (!marker) return false;
  if (taint !== 'marker' && taint !== 'variant' && taint !== 'driver-marker') return false;
  const sink = String(f.sink || '');
  return /^request path:\s*(POST|PUT|PATCH|DELETE)\b/i.test(sink);
}

function isConfirmedFinding(f) {
  const t = String((f && f.type) || '');
  if (t.indexOf('CSPT') === 0) return isConfirmedCspt(f);
  if (t.indexOf('DOM XSS') === 0) return !!(f && f.execution && f.execution.status === 'confirmed');
  return false;
}

module.exports = { isConfirmedFinding, isConfirmedCspt };
