'use strict';

const https = require('https');
const { URL } = require('url');
const { isConfirmedFinding } = require('./confirm');

const MAX_FIELD = 1000;

function clip(v, n) {
  const s = String(v == null ? '' : v);
  const max = n || MAX_FIELD;
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

function cleanUrl(raw) {
  try {
    const u = new URL(String(raw || ''));
    u.searchParams.delete('__dh_canary');
    return u.href;
  } catch (e) {
    return String(raw || '');
  }
}

function findingKind(type) {
  const t = String(type || '');
  if (t.indexOf('CSPT') === 0) return 'CSPT';
  if (t.indexOf('DOM XSS') === 0) return 'XSS';
  return t || 'Finding';
}

function vulnerableParam(f) {
  if (f && f.execution && f.execution.key) return String(f.execution.key);
  return String((f && f.source) || 'unknown');
}

function sourceParams(f) {
  return String((f && f.source) || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function unique(list) {
  const seen = new Set();
  const out = [];
  for (const v of list) {
    if (!v || seen.has(v)) continue;
    seen.add(v);
    out.push(v);
  }
  return out;
}

function craftedUrls(f, kind) {
  const urls = [];
  if (kind === 'XSS') {
    const attempts = (f && f.execution && f.execution.attempts) || [];
    for (const a of attempts) {
      if (a && a.confirmed && a.url) urls.push(cleanUrl(a.url));
    }
    if (!urls.length && f && f.route) urls.push(cleanUrl(f.route));
  } else {
    const base = cleanUrl(f && f.route);
    const params = sourceParams(f);
    for (const p of params) {
      try {
        const u = new URL(base);
        // Suggested traversal payload for the vulnerable query parameter.
        u.searchParams.set(p, '../../admin');
        urls.push(u.href);
      } catch (e) {
        urls.push(base);
      }
    }
    if (!urls.length) urls.push(base);
  }
  return unique(urls);
}

function buildPayload(f) {
  const kind = findingKind(f && f.type);
  const host = String((f && f.host) || 'unknown');
  const param = vulnerableParam(f);
  const urls = craftedUrls(f, kind);
  const fields = [
    { name: 'Vulnerability type', value: kind, inline: true },
    { name: 'Vulnerable parameter', value: '`' + clip(param, 200) + '`', inline: true }
  ];

  urls.slice(0, 12).forEach((u, i) => {
    fields.push({
      name: urls.length > 1 ? 'Crafted URL ' + (i + 1) : 'Crafted URL',
      value: '```' + clip(u, 1000) + '```'
    });
  });

  if (kind === 'CSPT' && f && f.evidence && f.evidence.value) {
    fields.push({ name: 'Observed request', value: '`' + clip(f.evidence.value, 1000) + '`' });
  } else if (f && f.sink) {
    fields.push({ name: 'Sink', value: '`' + clip(f.sink, 200) + '`', inline: true });
  }

  if (f && f.id) fields.push({ name: 'Finding ID', value: '`' + clip(f.id, 80) + '`', inline: true });

  return {
    username: 'DOM Hunter',
    embeds: [{
      title: clip('[' + kind + '] Confirmed on ' + host, 250),
      description: clip(
        'Finding: `' + String((f && f.id) || '') + '`\n' +
        'Route: ' + cleanUrl(f && f.route) + '\n' +
        'Status: ' + String((f && f.status) || 'CONFIRMED'),
        2000
      ),
      color: kind === 'CSPT' ? 0xe67e22 : 0xe74c3c,
      fields: fields.slice(0, 25),
      footer: { text: 'DOM Hunter' },
      timestamp: new Date().toISOString()
    }]
  };
}

function send(webhookUrl, payload, log) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(String(webhookUrl)); } catch (e) {
      log('discord notification skipped: invalid webhook URL');
      return resolve(false);
    }
    if (u.protocol !== 'https:') {
      log('discord notification skipped: webhook must be https');
      return resolve(false);
    }

    const body = Buffer.from(JSON.stringify(payload));
    const req = https.request({
      hostname: u.hostname,
      port: u.port || 443,
      path: u.pathname + u.search,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': body.length,
        'user-agent': 'DOM-Hunter/0.1'
      }
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; if (data.length > 2000) data = data.slice(0, 2000); });
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve(true);
        } else {
          log('discord notification failed: HTTP ' + res.statusCode + ' ' + data.slice(0, 200));
          resolve(false);
        }
      });
    });

    req.on('error', (e) => {
      log('discord notification failed: ' + e.message);
      resolve(false);
    });
    req.setTimeout(10000, () => {
      req.destroy(new Error('timeout'));
    });
    req.end(body);
  });
}

function notifyFinding(f, cfg, log) {
  const lg = log || (() => {});
  if (!isConfirmedFinding(f)) {
    lg('discord notification skipped: not a confirmed finding (' + String((f && f.type) || 'unknown') + ')');
    return Promise.resolve(false);
  }
  const url = cfg && cfg.discordWebhookUrl ? String(cfg.discordWebhookUrl).trim() : '';
  if (!url) return Promise.resolve(false);
  return send(url, buildPayload(f), lg);
}

module.exports = { notifyFinding, buildPayload, craftedUrls, cleanUrl, findingKind };
