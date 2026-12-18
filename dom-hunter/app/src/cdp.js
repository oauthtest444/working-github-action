'use strict';

const http = require('http');
const WebSocket = require('ws');

function httpJson(port, path) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: 'localhost', port, path, method: 'GET', timeout: 5000 },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (d) => (body += d));
        res.on('end', () => {
          try { resolve(JSON.parse(body)); }
          catch (e) { reject(new Error('bad JSON from ' + path + ': ' + body.slice(0, 120))); }
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('timeout ' + path)));
    req.on('error', reject);
    req.end();
  });
}

class CDP {
  constructor() {
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Set();
    this.closed = false;
  }

  static version(port) { return httpJson(port, '/json/version'); }

  async connect(wsUrl) {
    await new Promise((resolve, reject) => {
      this.ws = new WebSocket(wsUrl, { perMessageDeflate: false, maxPayload: 128 * 1024 * 1024 });
      this.ws.once('open', resolve);
      this.ws.once('error', reject);
    });
    this.ws.on('message', (data) => this._onMessage(data));
    this.ws.on('close', () => {
      this.closed = true;
      this._emit({ method: '__closed', params: {} });
    });
    return this;
  }

  _onMessage(raw) {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch (e) { return; }
    if (msg.id && this.pending.has(msg.id)) {
      const p = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message + ' (' + (msg.error.code || '') + ')'));
      else p.resolve(msg.result);
      return;
    }
    this._emit(msg);
  }

  _emit(msg) {
    for (const fn of this.listeners) {
      try { fn(msg); } catch (e) { /* never break the socket */ }
    }
  }

  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }

  send(method, params = {}, sessionId) {
    if (!this.ws || this.ws.readyState !== 1) return Promise.reject(new Error('CDP not connected'));
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try { this.ws.send(JSON.stringify(payload)); }
      catch (e) { this.pending.delete(id); reject(e); return; }
      const timer = setTimeout(() => {
        if (this.pending.has(id)) { this.pending.delete(id); reject(new Error('CDP timeout: ' + method)); }
      }, 20000);
      timer.unref && timer.unref();
    });
  }
}

module.exports = { CDP, httpJson };
