'use strict';

/*
 * SQLite-backed vault for confirmed findings.
 *
 * The live watcher is intentionally ephemeral: tabs, listeners and probes are
 * rebuilt every session. This store keeps the confirmed flows that matter, so
 * the panel can show history, export results and send Discord notifications
 * exactly once per finding.
 */

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const {
  findingFingerprint, originOf, hostOf, routeKeyOf, payloadText, payloadMode
} = require('./finding-utils');

const DEFAULT_FILE = path.join(__dirname, 'data', 'msg-hunter.db');

function isoNow() { return new Date().toISOString(); }

function isoAt(value) {
  if (!value) return isoNow();
  const d = new Date(value);
  return Number.isFinite(d.getTime()) ? d.toISOString() : isoNow();
}

class FindingStore {
  constructor(opts) {
    const o = opts || {};
    this.file = o.file || DEFAULT_FILE;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    this.db = new DatabaseSync(this.file);
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA synchronous = NORMAL');
    this.migrate();
    this.stmtByFp = this.db.prepare('SELECT * FROM findings WHERE fingerprint = ?');
    this.stmtById = this.db.prepare('SELECT * FROM findings WHERE id = ?');
    this.stmtTombstone = this.db.prepare('SELECT fingerprint, deleted_at FROM tombstones WHERE fingerprint = ?');
    this.stmtInsert = this.db.prepare(
      'INSERT INTO findings (fingerprint, host, origin, route, route_key, source, sink, ' +
      'probe_type, probe_channel, guard_strength, guard_evidence, payload, payload_mode, ' +
      'sink_value, message_origin, first_seen, last_seen, seen_count, notified, raw_json) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?)'
    );
    this.stmtTouch = this.db.prepare(
      'UPDATE findings SET host = ?, origin = ?, route = ?, route_key = ?, source = ?, ' +
      'sink = ?, probe_type = ?, probe_channel = ?, guard_strength = ?, guard_evidence = ?, ' +
      'payload = ?, payload_mode = ?, sink_value = ?, message_origin = ?, last_seen = ?, ' +
      'seen_count = seen_count + ?, raw_json = ? WHERE fingerprint = ?'
    );
  }

  migrate() {
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS findings (' +
      ' id INTEGER PRIMARY KEY AUTOINCREMENT,' +
      ' fingerprint TEXT NOT NULL UNIQUE,' +
      ' host TEXT NOT NULL DEFAULT "",' +
      ' origin TEXT NOT NULL DEFAULT "",' +
      ' route TEXT NOT NULL,' +
      ' route_key TEXT NOT NULL DEFAULT "",' +
      ' source TEXT NOT NULL DEFAULT "",' +
      ' sink TEXT NOT NULL DEFAULT "",' +
      ' probe_type TEXT NOT NULL DEFAULT "",' +
      ' probe_channel TEXT NOT NULL DEFAULT "",' +
      ' guard_strength TEXT NOT NULL DEFAULT "",' +
      ' guard_evidence TEXT NOT NULL DEFAULT "",' +
      ' payload TEXT NOT NULL DEFAULT "",' +
      ' payload_mode TEXT NOT NULL DEFAULT "json",' +
      ' sink_value TEXT NOT NULL DEFAULT "",' +
      ' message_origin TEXT NOT NULL DEFAULT "",' +
      ' first_seen TEXT NOT NULL,' +
      ' last_seen TEXT NOT NULL,' +
      ' seen_count INTEGER NOT NULL DEFAULT 1,' +
      ' notified INTEGER NOT NULL DEFAULT 0,' +
      ' notified_at TEXT NOT NULL DEFAULT "",' +
      ' notify_error TEXT NOT NULL DEFAULT "",' +
      ' raw_json TEXT NOT NULL DEFAULT ""' +
      ');' +
      'CREATE INDEX IF NOT EXISTS idx_findings_last_seen ON findings(last_seen DESC);' +
      'CREATE INDEX IF NOT EXISTS idx_findings_origin ON findings(origin);' +
      'CREATE INDEX IF NOT EXISTS idx_findings_route_key ON findings(route_key);' +
      'CREATE TABLE IF NOT EXISTS notifications (' +
      ' id INTEGER PRIMARY KEY AUTOINCREMENT,' +
      ' finding_id INTEGER NOT NULL,' +
      ' at TEXT NOT NULL,' +
      ' ok INTEGER NOT NULL,' +
      ' detail TEXT NOT NULL DEFAULT ""' +
      ');' +
      'CREATE TABLE IF NOT EXISTS tombstones (' +
      ' fingerprint TEXT PRIMARY KEY,' +
      ' deleted_at TEXT NOT NULL' +
      ');'
    );
  }

  close() {
    try { this.db.close(); } catch (e) {}
  }

  rowFor(f) {
    const route = String((f && f.route) || '');
    const g = f && f.guard;
    const guardStrength = g && typeof g === 'object' ? String(g.strength || '') : String(g || '');
    const guardEvidence = g && typeof g === 'object' ? String(g.evidence || '') : '';
    const raw = (() => {
      try { return JSON.stringify(f).slice(0, 20000); } catch (e) { return ''; }
    })();
    return {
      fingerprint: findingFingerprint(f),
      host: hostOf(route),
      origin: originOf(route),
      route: route,
      routeKey: routeKeyOf(route),
      source: String((f && f.source) || ''),
      sink: String((f && f.sink) || ''),
      probeType: String((f && f.probeType) || ''),
      probeChannel: String((f && f.probeChannel) || ''),
      guardStrength: guardStrength,
      guardEvidence: guardEvidence,
      payload: payloadText(f),
      payloadMode: payloadMode(f),
      sinkValue: String((f && f.sinkValue) || ''),
      messageOrigin: String((f && f.messageOrigin) || ''),
      at: isoAt(f && f.at),
      rawJson: raw
    };
  }

  upsert(f) {
    if (!f) return { inserted: false, row: null };
    const r = this.rowFor(f);
    const tomb = this.stmtTombstone.get(r.fingerprint);
    if (tomb) {
      // Suppress re-adding the same observation after the user deleted it.
      // A fresh probe observation (timestamp newer than the deletion) is a
      // new confirmation and is allowed back into the vault.
      if (!(r.at && r.at > String(tomb.deleted_at || ''))) {
        return { inserted: false, tombstoned: true, row: null };
      }
      this.db.prepare('DELETE FROM tombstones WHERE fingerprint = ?').run(r.fingerprint);
    }
    const existing = this.stmtByFp.get(r.fingerprint);
    if (existing) {
      const prev = String(existing.last_seen || '');
      const bump = r.at > prev ? 1 : 0;
      const lastSeen = bump ? r.at : prev;
      // The live watcher re-observes the same finding every sync tick. Skip
      // identical writes so the WAL does not grow while nothing changed.
      const same = bump === 0 &&
        String(existing.payload || '') === r.payload &&
        String(existing.guard_strength || '') === r.guardStrength &&
        String(existing.guard_evidence || '') === r.guardEvidence &&
        String(existing.message_origin || '') === r.messageOrigin;
      if (!same) {
        this.stmtTouch.run(
          r.host, r.origin, r.route, r.routeKey, r.source, r.sink, r.probeType,
          r.probeChannel, r.guardStrength, r.guardEvidence, r.payload, r.payloadMode,
          r.sinkValue, r.messageOrigin, lastSeen, bump, r.rawJson, r.fingerprint
        );
      }
      return { inserted: false, row: this.toApi(this.stmtByFp.get(r.fingerprint)) };
    }
    const res = this.stmtInsert.run(
      r.fingerprint, r.host, r.origin, r.route, r.routeKey, r.source, r.sink,
      r.probeType, r.probeChannel, r.guardStrength, r.guardEvidence, r.payload,
      r.payloadMode, r.sinkValue, r.messageOrigin, r.at, r.at, r.rawJson
    );
    const id = Number(res.lastInsertRowid);
    return { inserted: true, row: this.toApi(this.stmtById.get(id)) };
  }

  upsertMany(findings) {
    const inserted = [];
    let updated = 0;
    let tombstoned = 0;
    for (const f of findings || []) {
      const r = this.upsert(f);
      if (r.inserted && r.row) inserted.push(r.row);
      else if (r.tombstoned) tombstoned++;
      else if (r.row) updated++;
    }
    return { inserted: inserted, updated: updated, tombstoned: tombstoned };
  }

  isTombstoned(fp) {
    return !!this.stmtTombstone.get(fp);
  }

  listForResults() {
    const rows = this.db.prepare('SELECT * FROM findings ORDER BY last_seen DESC, id DESC').all();
    return rows.map((row) => {
      const api = this.toApi(row);
      let src = null;
      try { src = JSON.parse(row.raw_json || 'null'); } catch (e) {}
      if (!src || typeof src !== 'object') src = {};
      const guard = src.guard && typeof src.guard === 'object' ? src.guard : {};
      return Object.assign({}, src, {
        id: api.code || ('MH-' + api.id),
        dbId: api.id,
        fingerprint: api.fingerprint,
        route: api.route || src.route || '',
        source: api.source || src.source || '',
        sink: api.sink || src.sink || '',
        probeType: api.probeType || src.probeType || '',
        probeChannel: api.probeChannel || src.probeChannel || '',
        sinkValue: api.sinkValue || src.sinkValue || '',
        messageOrigin: api.messageOrigin || src.messageOrigin || 'probe',
        guard: Object.assign({}, guard, {
          strength: api.guardStrength || guard.strength || 'none',
          evidence: api.guardEvidence || guard.evidence || '',
          handler: typeof guard.handler === 'string' ? guard.handler : ''
        }),
        executed: true,
        selfExecuted: false,
        at: api.lastSeen || src.at || '',
        firstSeen: api.firstSeen,
        lastSeen: api.lastSeen,
        fromDb: true
      });
    });
  }

  toApi(row) {
    if (!row) return null;
    const id = Number(row.id);
    return {
      id: id,
      code: 'MH-' + String(id).padStart(4, '0'),
      fingerprint: row.fingerprint,
      host: row.host,
      origin: row.origin,
      route: row.route,
      routeKey: row.route_key,
      source: row.source,
      sink: row.sink,
      probeType: row.probe_type,
      probeChannel: row.probe_channel,
      guardStrength: row.guard_strength,
      guardEvidence: row.guard_evidence,
      payload: row.payload,
      payloadMode: row.payload_mode,
      sinkValue: row.sink_value,
      messageOrigin: row.message_origin,
      firstSeen: row.first_seen,
      lastSeen: row.last_seen,
      seenCount: Number(row.seen_count || 0),
      notified: Number(row.notified || 0),
      notifiedAt: row.notified_at,
      notifyError: row.notify_error
    };
  }

  list(opts) {
    const o = opts || {};
    const where = [];
    const args = [];
    const q = String(o.q || '').trim();
    if (q) {
      const like = '%' + q + '%';
      where.push('(route LIKE ? OR payload LIKE ? OR source LIKE ? OR sink LIKE ? OR probe_type LIKE ? OR host LIKE ? OR origin LIKE ?)');
      args.push(like, like, like, like, like, like, like);
    }
    if (o.host) { where.push('host = ?'); args.push(String(o.host)); }
    if (o.origin) { where.push('origin = ?'); args.push(String(o.origin)); }
    if (o.status === 'sent') where.push('notified = 1');
    else if (o.status === 'pending') where.push('notified = 0');
    else if (o.status === 'failed') where.push('notified = 2');
    else if (o.status === 'disabled') where.push('notified = 3');
    const limit = Math.max(1, Math.min(1000, Number(o.limit) || 200));
    const offset = Math.max(0, Number(o.offset) || 0);
    const sql = 'SELECT * FROM findings' +
      (where.length ? ' WHERE ' + where.join(' AND ') : '') +
      ' ORDER BY last_seen DESC, id DESC LIMIT ? OFFSET ?';
    const rows = this.db.prepare(sql).all(...args.concat([limit, offset]));
    return rows.map((r) => this.toApi(r));
  }

  count(opts) {
    const o = opts || {};
    const where = [];
    const args = [];
    const q = String(o.q || '').trim();
    if (q) {
      const like = '%' + q + '%';
      where.push('(route LIKE ? OR payload LIKE ? OR source LIKE ? OR sink LIKE ? OR probe_type LIKE ? OR host LIKE ? OR origin LIKE ?)');
      args.push(like, like, like, like, like, like, like);
    }
    if (o.host) { where.push('host = ?'); args.push(String(o.host)); }
    if (o.status === 'sent') where.push('notified = 1');
    else if (o.status === 'pending') where.push('notified = 0');
    else if (o.status === 'failed') where.push('notified = 2');
    else if (o.status === 'disabled') where.push('notified = 3');
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM findings' +
      (where.length ? ' WHERE ' + where.join(' AND ') : '')).get(...args);
    return Number(row && row.n || 0);
  }

  stats() {
    const total = Number(this.db.prepare('SELECT COUNT(*) AS n FROM findings').get().n || 0);
    const origins = Number(this.db.prepare('SELECT COUNT(DISTINCT origin) AS n FROM findings').get().n || 0);
    const routes = Number(this.db.prepare('SELECT COUNT(DISTINCT route_key) AS n FROM findings').get().n || 0);
    const sent = Number(this.db.prepare('SELECT COUNT(*) AS n FROM findings WHERE notified = 1').get().n || 0);
    const pending = Number(this.db.prepare('SELECT COUNT(*) AS n FROM findings WHERE notified = 0').get().n || 0);
    const failed = Number(this.db.prepare('SELECT COUNT(*) AS n FROM findings WHERE notified = 2').get().n || 0);
    const today = isoNow().slice(0, 10);
    const todayCount = Number(this.db.prepare('SELECT COUNT(*) AS n FROM findings WHERE substr(first_seen,1,10) = ?').get(today).n || 0);
    const last = this.db.prepare('SELECT last_seen FROM findings ORDER BY last_seen DESC LIMIT 1').get();
    return {
      total: total,
      origins: origins,
      routes: routes,
      sent: sent,
      pending: pending,
      failed: failed,
      today: todayCount,
      lastSeen: last ? last.last_seen : ''
    };
  }

  hosts() {
    return this.db.prepare(
      'SELECT host, origin, COUNT(*) AS total FROM findings GROUP BY host, origin ORDER BY total DESC, host ASC'
    ).all().map((r) => ({ host: r.host, origin: r.origin, total: Number(r.total || 0) }));
  }

  get(id) {
    const row = this.stmtById.get(Number(id));
    return this.toApi(row);
  }

  remove(id) {
    const row = this.stmtById.get(Number(id));
    if (!row) return false;
    const now = isoNow();
    this.db.prepare('INSERT OR REPLACE INTO tombstones (fingerprint, deleted_at) VALUES (?, ?)').run(row.fingerprint, now);
    this.db.prepare('DELETE FROM findings WHERE id = ?').run(Number(id));
    return true;
  }

  notificationHistory(id) {
    return this.db.prepare('SELECT * FROM notifications WHERE finding_id = ? ORDER BY id DESC LIMIT 50').all(Number(id)).map((r) => ({
      id: Number(r.id),
      at: r.at,
      ok: Number(r.ok),
      detail: r.detail
    }));
  }

  markNotified(id, ok, detail) {
    const now = isoNow();
    const status = ok ? 1 : 2;
    this.db.prepare('UPDATE findings SET notified = ?, notified_at = ?, notify_error = ? WHERE id = ?')
      .run(status, now, String(detail || '').slice(0, 500), Number(id));
    this.db.prepare('INSERT INTO notifications (finding_id, at, ok, detail) VALUES (?, ?, ?, ?)')
      .run(Number(id), now, ok ? 1 : 0, String(detail || '').slice(0, 500));
  }

  markDisabled(id) {
    this.db.prepare('UPDATE findings SET notified = 3, notify_error = ? WHERE id = ? AND notified = 0')
      .run('webhook disabled', Number(id));
  }

  resetNotification(id) {
    this.db.prepare('UPDATE findings SET notified = 0, notify_error = "" WHERE id = ?').run(Number(id));
    return this.get(id);
  }

  pending() {
    return this.db.prepare('SELECT * FROM findings WHERE notified = 0 ORDER BY id ASC LIMIT 100').all().map((r) => this.toApi(r));
  }

  exportAll() {
    return this.db.prepare('SELECT * FROM findings ORDER BY id ASC').all().map((r) => this.toApi(r));
  }

  clearAll() {
    const rows = this.db.prepare('SELECT id, fingerprint FROM findings').all();
    const now = isoNow();
    const tomb = this.db.prepare('INSERT OR REPLACE INTO tombstones (fingerprint, deleted_at) VALUES (?, ?)');
    for (const r of rows) tomb.run(r.fingerprint, now);
    this.db.prepare('DELETE FROM findings').run();
    return rows.length;
  }
}

module.exports = { FindingStore, DEFAULT_FILE };
