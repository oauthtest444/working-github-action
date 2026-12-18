'use strict';

/*
 * Parse raw authentication headers copied from Burp Repeater (headers.txt) and
 * apply them to Chromium requests through the CDP Fetch domain.
 *
 * Header values are never logged.
 */

const fs = require('fs');

// Browser-managed / hop-by-hop headers that must not be overridden.
const RESTRICTED = new Set([
  'host',
  'content-length',
  'connection',
  'transfer-encoding',
  'upgrade',
  'proxy-connection',
  'keep-alive',
  'te',
  'trailer',
  'accept-encoding'
]);

function parseHeaderBlock(text) {
  const lines = String(text == null ? '' : text)
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .split('\n');

  const raw = [];
  let started = false;

  for (const line of lines) {
    if (!started) {
      if (!line.trim()) continue;
      // Skip HTTP request line from a Burp Repeater raw request.
      if (/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|TRACE|CONNECT)\s+\S+\s+HTTP\/\d/i.test(line)) continue;
      if (/^HTTP\/\d/i.test(line)) continue;
      if (/^\s*#/.test(line)) continue;
      started = true;
    }
    // A blank line ends the header block (request body follows).
    if (!line.trim()) {
      if (raw.length) break;
      continue;
    }
    // Obsolete folded header continuation.
    if (/^[ \t]/.test(line) && raw.length) {
      raw[raw.length - 1].value += ' ' + line.trim();
      continue;
    }
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const name = line.slice(0, idx).trim();
    if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(name)) continue;
    const value = line.slice(idx + 1).trim();
    raw.push({ name, value });
  }

  // Case-insensitive merge. Multiple Cookie lines are combined; other
  // duplicate header names keep the last value.
  const byLower = new Map();
  for (const h of raw) {
    const lower = h.name.toLowerCase();
    if (RESTRICTED.has(lower)) continue;
    if (byLower.has(lower)) {
      const cur = byLower.get(lower);
      if (lower === 'cookie') cur.value = cur.value ? cur.value + '; ' + h.value : h.value;
      else cur.value = h.value;
    } else {
      byLower.set(lower, { name: h.name, value: h.value });
    }
  }
  return Array.from(byLower.values()).filter((h) => h.value !== '');
}

function loadHeaderFile(file) {
  if (!file) return [];
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return [];
    throw e;
  }
  return parseHeaderBlock(text);
}

function mergeRequestHeaders(requestHeadersObj, authHeaders) {
  const auth = Array.isArray(authHeaders) ? authHeaders : [];
  const overridden = new Set(auth.map((h) => h.name.toLowerCase()));
  const out = [];
  const obj = requestHeadersObj && typeof requestHeadersObj === 'object' ? requestHeadersObj : {};
  for (const [name, value] of Object.entries(obj)) {
    if (value == null) continue;
    if (overridden.has(String(name).toLowerCase())) continue;
    out.push({ name, value: String(value) });
  }
  for (const h of auth) out.push({ name: h.name, value: h.value });
  return out;
}

module.exports = { parseHeaderBlock, loadHeaderFile, mergeRequestHeaders };
