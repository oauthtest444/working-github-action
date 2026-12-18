'use strict';

/*
 * Shared CDP endpoint helpers.
 *
 * Never use the hostname "localhost" for the debug browser: on Windows an
 * unrelated wildcard listener (e.g. a WSL/svchost relay) can own the IPv4
 * loopback on the same port. Node's Happy Eyeballs then races ::1 against
 * 127.0.0.1 and intermittently rejects with an empty AggregateError (which
 * surfaced as ERROR rows with no note in run-public-labs).
 *
 * Explicit loopback literals avoid DNS/dual-stack racing entirely.
 */

const http = require('http');

const LOOPBACK_HOSTS = ['::1', '127.0.0.1'];
const AGENTS = new Map();

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function agentFor(host, port) {
  const key = host + ':' + port;
  if (!AGENTS.has(key)) {
    AGENTS.set(key, new http.Agent({
      keepAlive: true,
      keepAliveMsecs: 15000,
      maxSockets: 4,
      maxFreeSockets: 2,
      timeout: 30000
    }));
  }
  return AGENTS.get(key);
}

function isTransientError(e) {
  const text = errorText(e);
  return /EADDRINUSE|EADDRNOTAVAIL|ECONNRESET|ECONNREFUSED|EPIPE|socket hang up|timeout/i.test(text);
}

function hostList() {
  const list = [];
  if (process.env.MH_CDP_HOST) list.push(process.env.MH_CDP_HOST);
  for (const h of LOOPBACK_HOSTS) list.push(h);
  return list.filter((h, i) => h && list.indexOf(h) === i);
}

function errorText(e) {
  if (!e) return 'unknown error';
  if (e.message) return e.message;
  if (Array.isArray(e.errors) && e.errors.length) return e.errors.map(errorText).join('; ');
  if (e.code) return e.code;
  return String(e);
}

function requestRaw(host, port, path, method, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host, port, path, method: method || 'GET', timeout: timeoutMs || 2500,
      agent: agentFor(host, port)
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { raw += d; });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          return reject(new Error('HTTP ' + res.statusCode + ' (' + host + ':' + port + path + ')'));
        }
        resolve({ status: res.statusCode, body: raw });
      });
    });
    req.setTimeout(timeoutMs || 2500, () => req.destroy(new Error('timeout ' + host + ':' + port + path)));
    req.on('error', reject);
    req.end();
  });
}

function requestJson(host, port, path, method, timeoutMs) {
  return requestRaw(host, port, path, method, timeoutMs).then((r) => {
    try { return r.body ? JSON.parse(r.body) : {}; } catch (e) {
      throw new Error('invalid JSON from ' + host + ':' + port + path);
    }
  });
}

// Point a target's ws:// URL at the loopback endpoint that actually answered
// the HTTP request (CDP derives the ws host from the request Host header).
function rewriteLoopback(wsUrl, host) {
  if (!host) return wsUrl;
  try {
    const u = new URL(wsUrl);
    const h = u.hostname.replace(/^\[|\]$/g, '');
    if (h !== 'localhost' && h !== '127.0.0.1' && h !== '::1') return wsUrl;
    const hostPart = host.indexOf(':') !== -1 ? '[' + host + ']' : host;
    return u.protocol + '//' + hostPart + (u.port ? ':' + u.port : '') + u.pathname + u.search;
  } catch (e) {
    return wsUrl;
  }
}

// Sequential CDP HTTP client: sticks to the last working host and falls back
// to the next loopback address when a request fails.
function createCdpHttp(port, opts) {
  const o = opts || {};
  const hosts = (o.hosts || hostList()).slice();
  let current = '';
  async function run(mode, method, path, timeoutMs) {
    const order = current ? [current].concat(hosts.filter((h) => h !== current)) : hosts;
    const errors = [];
    for (const host of order) {
      let lastErr = null;
      for (let attempt = 1; attempt <= 4; attempt++) {
        try {
          const data = mode === 'text'
            ? (await requestRaw(host, port, path, method || 'GET', timeoutMs)).body
            : await requestJson(host, port, path, method || 'GET', timeoutMs);
          current = host;
          return { host, data };
        } catch (e) {
          lastErr = e;
          if (attempt >= 4 || !isTransientError(e)) break;
          await sleep(120 * attempt);
        }
      }
      errors.push(host + ': ' + errorText(lastErr));
      if (current === host) current = '';
    }
    throw new Error('CDP ' + (method || 'GET') + ' ' + path + ' failed (' + errors.join('; ') + ')');
  }
  return {
    port: Number(port),
    hosts,
    request(method, path, timeoutMs) { return run('json', method, path, timeoutMs); },
    requestText(method, path, timeoutMs) { return run('text', method, path, timeoutMs); },
    get host() { return current; },
    set host(h) { current = h || ''; }
  };
}

module.exports = {
  LOOPBACK_HOSTS,
  hostList,
  errorText,
  requestRaw,
  requestJson,
  rewriteLoopback,
  createCdpHttp
};
