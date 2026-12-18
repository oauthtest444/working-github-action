'use strict';

/*
 * Persistent SQLite vault for confirmed DOM Hunter findings.
 *
 * The live scanner is intentionally ephemeral: tabs, flows, probes and
 * execution state are rebuilt every session. This store keeps confirmed
 * findings across restarts so Results and Database stay populated, and it
 * tombstones deleted observations so disk/live sync cannot immediately
 * re-insert them.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const { isConfirmedCspt } = require('./confirm');

const DEFAULT_FILE = path.join(__dirname, '..', '..', 'data', 'dom-hunter.db');

function isoNow() { return new Date().toISOString(); }

function isoAt(value) {
  if (!value) return isoNow();
  const d = new Date(value);
  return Number.isFinite(d.getTime()) ? d.toISOString() : isoNow();
}

function sha256(s) {
  return crypto.createHash('sha256').update(String(s)).digest('hex');
}

function safeHost(host) {
  return String(host || 'unknown').replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 120) || 'unknown';
}

function hostOf(route, host) {
  if (host) return String(host);
  try { return new URL(String(route || '')).hostname || 'unknown'; } catch (e) { return 'unknown'; }
}

function originOf(route) {
  try { return new URL(String(route || '')).origin; } catch (e) { return ''; }
}

function isCanaryValue(v) {
  return /^dh[0-9a-f]{10}$/.test(String(v || ''));
}

function cleanRoute(raw) {
  const s = String(raw || '');
  if (!s) return '';
  try {
    const u = new URL(s);
    const rm = [];
    u.searchParams.forEach((v, k) => {
      if (k === '__dh_canary' || isCanaryValue(v)) rm.push(k);
    });
    for (const k of rm) u.searchParams.delete(k);
    let h = String(u.hash || '');
    if (h.length > 1) {
      const body = h.slice(1);
      const qi = body.indexOf('?');
      if (qi !== -1) {
        const base = body.slice(0, qi);
        const hp = new URLSearchParams(body.slice(qi + 1));
        let changed = false;
        for (const k of Array.from(new Set(hp.keys()))) {
          const vals = hp.getAll(k);
          const kept = vals.filter((v) => k !== '__dh_canary' && !isCanaryValue(v));
          if (kept.length !== vals.length) {
            changed = true;
            hp.delete(k);
            for (const v of kept) hp.append(k, v);
          }
        }
        if (changed) {
          const q = hp.toString();
          const next = base + (q ? '?' + q : '');
          u.hash = next ? '#' + next : '';
        }
      } else if (body.indexOf('=') !== -1) {
        const hp = new URLSearchParams(body);
        let changed = false;
        for (const k of Array.from(new Set(hp.keys()))) {
          const vals = hp.getAll(k);
          const kept = vals.filter((v) => k !== '__dh_canary' && !isCanaryValue(v));
          if (kept.length !== vals.length) {
            changed = true;
            hp.delete(k);
            for (const v of kept) hp.append(k, v);
          }
        }
        if (changed) {
          const q = hp.toString();
          u.hash = q ? '#' + q : '';
        }
      } else if (isCanaryValue(body.replace(/^[!#]/, ''))) {
        u.hash = '';
      }
    }
    return u.href;
  } catch (e) {
    return s.replace(/[?&](?:__dh_canary|[^=&#]+)=dh[0-9a-f]{10}(?=&|#|$)/g, '');
  }
}

function routeIdentity(route) {
  const clean = cleanRoute(route);
  try {
    const u = new URL(clean);
    return u.origin + u.pathname;
  } catch (e) { return clean; }
}

function routeKeyOf(route) {
  return routeIdentity(route);
}

function findingFingerprint(f) {
  const route = cleanRoute(f && f.route);
  const host = hostOf(route, f && f.host);
  const type = String((f && f.type) || '').trim();
  const source = String((f && f.source) || '').trim();
  const sink = String((f && f.sink) || '').trim();
  return sha256([host, routeIdentity(route), type, source, sink].join('|'));
}

function safeJson(v) {
  try { return JSON.stringify(v); } catch (e) { return ''; }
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
    // Remove legacy CSPT rows that were wrongly stored as confirmed.
    try { this.db.prepare("DELETE FROM findings WHERE type LIKE 'CSPT%'").run(); } catch (e) {}

    this.stmtByFp = this.db.prepare('SELECT * FROM findings WHERE fingerprint = ?');
    this.stmtById = this.db.prepare('SELECT * FROM findings WHERE id = ?');
    this.stmtTombstone = this.db.prepare('SELECT fingerprint, deleted_at FROM tombstones WHERE fingerprint = ?');
    this.stmtTomb = this.db.prepare('INSERT OR REPLACE INTO tombstones (fingerprint, deleted_at) VALUES (?, ?)');
    this.stmtInsert = this.db.prepare(
      'INSERT INTO findings (fingerprint, host, origin, route, route_key, finding_id, ' +
      'type, source, sink, severity, confidence, status, execution_status, payload, ' +
      'report_file, note, first_seen, last_seen, seen_count, raw_json) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)'
    );
    this.stmtTouch = this.db.prepare(
      'UPDATE findings SET host = ?, origin = ?, route = ?, route_key = ?, finding_id = ?, ' +
      'type = ?, source = ?, sink = ?, severity = ?, confidence = ?, status = ?, ' +
      'execution_status = ?, payload = ?, report_file = ?, note = ?, last_seen = ?, ' +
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
      ' route TEXT NOT NULL DEFAULT "",' +
      ' route_key TEXT NOT NULL DEFAULT "",' +
      ' finding_id TEXT NOT NULL DEFAULT "",' +
      ' type TEXT NOT NULL DEFAULT "",' +
      ' source TEXT NOT NULL DEFAULT "",' +
      ' sink TEXT NOT NULL DEFAULT "",' +
      ' severity TEXT NOT NULL DEFAULT "",' +
      ' confidence TEXT NOT NULL DEFAULT "",' +
      ' status TEXT NOT NULL DEFAULT "",' +
      ' execution_status TEXT NOT NULL DEFAULT "",' +
      ' payload TEXT NOT NULL DEFAULT "",' +
      ' report_file TEXT NOT NULL DEFAULT "",' +
      ' note TEXT NOT NULL DEFAULT "",' +
      ' first_seen TEXT NOT NULL,' +
      ' last_seen TEXT NOT NULL,' +
      ' seen_count INTEGER NOT NULL DEFAULT 1,' +
      ' raw_json TEXT NOT NULL DEFAULT ""' +
      ');' +
      'CREATE INDEX IF NOT EXISTS idx_dh_findings_last_seen ON findings(last_seen DESC);' +
      'CREATE INDEX IF NOT EXISTS idx_dh_findings_host ON findings(host);' +
      'CREATE INDEX IF NOT EXISTS idx_dh_findings_type ON findings(type);' +
      'CREATE INDEX IF NOT EXISTS idx_dh_findings_report ON findings(report_file);' +
      'CREATE TABLE IF NOT EXISTS tombstones (' +
      ' fingerprint TEXT PRIMARY KEY,' +
      ' deleted_at TEXT NOT NULL' +
      ');'
    );
    this._normalizeExisting();
  }

  // Migrate/merge rows written with the older canary-laden route fingerprint.
  _normalizeExisting() {
    let rows = [];
    try { rows = this.db.prepare('SELECT * FROM findings ORDER BY id ASC').all(); }
    catch (e) { return; }
    if (!rows.length) return;
    const groups = new Map();
    for (const row of rows) {
      const cleaned = cleanRoute(row.route || '');
      const fp = findingFingerprint({
        route: row.route,
        host: row.host,
        type: row.type,
        source: row.source,
        sink: row.sink
      });
      let g = groups.get(fp);
      if (!g) { g = { fp, rows: [] }; groups.set(fp, g); }
      g.rows.push({ row, cleaned, routeKey: routeKeyOf(cleaned) });
    }
    const hasSearch = (u) => { try { return !!new URL(u).search; } catch (e) { return false; } };
    for (const g of groups.values()) {
      if (g.rows.length === 1) {
        const r = g.rows[0];
        const route = r.cleaned || r.row.route || '';
        if (r.row.fingerprint !== g.fp || r.row.route !== route || r.row.route_key !== r.routeKey) {
          this.db.prepare('UPDATE findings SET fingerprint = ?, route = ?, route_key = ? WHERE id = ?')
            .run(g.fp, route, r.routeKey, r.row.id);
        }
        continue;
      }
      const sorted = g.rows.slice().sort((a, b) => {
        const ta = String(a.row.last_seen || '');
        const tb = String(b.row.last_seen || '');
        if (ta !== tb) return ta < tb ? 1 : -1;
        return Number(b.row.id) - Number(a.row.id);
      });
      const primary = sorted[0];
      const primaryId = Number(primary.row.id);
      const rich = g.rows.find((r) => hasSearch(r.cleaned)) || primary;
      const route = primary.cleaned && hasSearch(primary.cleaned)
        ? primary.cleaned
        : (rich.cleaned || primary.row.route || '');
      let firstSeen = String(primary.row.first_seen || '');
      let lastSeen = String(primary.row.last_seen || '');
      let seenCount = 1;
      for (const x of g.rows) {
        if (String(x.row.first_seen || '') && (!firstSeen || String(x.row.first_seen) < firstSeen)) firstSeen = String(x.row.first_seen);
        if (String(x.row.last_seen || '') > lastSeen) lastSeen = String(x.row.last_seen);
      }
      seenCount = g.rows.reduce((n, x) => n + Math.max(1, Number(x.row.seen_count || 1)), 0);
      for (const x of g.rows) {
        if (Number(x.row.id) !== primaryId) this.db.prepare('DELETE FROM findings WHERE id = ?').run(Number(x.row.id));
      }
      this.db.prepare(
        'UPDATE findings SET fingerprint = ?, route = ?, route_key = ?, first_seen = ?, last_seen = ?, seen_count = ? WHERE id = ?'
      ).run(g.fp, route, routeKeyOf(route), firstSeen, lastSeen, seenCount, primaryId);
    }
  }

  close() {
    try { this.db.close(); } catch (e) {}
  }

  rowFor(f) {
    const route = cleanRoute(String((f && f.route) || ''));
    const host = hostOf(route, f && f.host);
    const ex = (f && f.execution) || {};
    const ev = (f && f.evidence) || {};
    const findingId = String((f && f.id) || '');
    let reportFile = String((f && f.reportFile) || '').replace(/\\/g, '/');
    if (!reportFile && findingId && !/^pending-/.test(findingId)) {
      reportFile = safeHost(host) + '/findings/' + findingId + '.md';
    }
    const payload = String(ex.payload || f && f.payload || ev.value || '');
    return {
      fingerprint: findingFingerprint(f),
      host: host,
      origin: originOf(route),
      route: route,
      routeKey: routeKeyOf(route),
      findingId: findingId,
      type: String((f && f.type) || ''),
      source: String((f && f.source) || ''),
      sink: String((f && f.sink) || ''),
      severity: String((f && f.severity) || ''),
      confidence: String((f && f.confidence) || ''),
      status: String((f && f.status) || ''),
      executionStatus: String(ex.status || ''),
      payload: payload,
      reportFile: reportFile,
      note: String((f && f.note) || ''),
      at: isoAt(f && (f.at || f.lastSeen || f.firstSeen)),
      rawJson: String(safeJson(f)).slice(0, 40000)
    };
  }

  upsert(f, opts) {
    if (!f) return { inserted: false, updated: false, tombstoned: false, row: null };
    // The confirmed vault never stores unverified CSPT flow observations.
    if (String((f && f.type) || '').indexOf('CSPT') === 0 && !isConfirmedCspt(f)) {
      return { inserted: false, updated: false, tombstoned: false, row: null };
    }
    const o = opts || {};
    const r = this.rowFor(f);
    const tomb = this.stmtTombstone.get(r.fingerprint);
    if (tomb) {
      // Suppress re-adding the same observation after deletion until a newer
      // observation timestamp is seen (fresh probe / scan).
      if (!(r.at > String(tomb.deleted_at || ''))) {
        return { inserted: false, updated: false, tombstoned: true, row: null };
      }
      this.db.prepare('DELETE FROM tombstones WHERE fingerprint = ?').run(r.fingerprint);
    }
    const existing = this.stmtByFp.get(r.fingerprint);
    if (existing) {
      if (o.insertOnly) {
        return { inserted: false, updated: false, tombstoned: false, row: this.toApi(existing) };
      }
      const prev = String(existing.last_seen || '');
      const bump = r.at > prev ? 1 : 0;
      const lastSeen = bump ? r.at : prev;
      const same = bump === 0 &&
        String(existing.host || '') === r.host &&
        String(existing.origin || '') === r.origin &&
        String(existing.route || '') === r.route &&
        String(existing.route_key || '') === r.routeKey &&
        String(existing.finding_id || '') === r.findingId &&
        String(existing.type || '') === r.type &&
        String(existing.source || '') === r.source &&
        String(existing.sink || '') === r.sink &&
        String(existing.severity || '') === r.severity &&
        String(existing.confidence || '') === r.confidence &&
        String(existing.status || '') === r.status &&
        String(existing.execution_status || '') === r.executionStatus &&
        String(existing.payload || '') === r.payload &&
        String(existing.report_file || '') === r.reportFile &&
        String(existing.note || '') === r.note &&
        String(existing.raw_json || '') === r.rawJson;
      if (!same) {
        this.stmtTouch.run(
          r.host, r.origin, r.route, r.routeKey, r.findingId,
          r.type, r.source, r.sink, r.severity, r.confidence, r.status,
          r.executionStatus, r.payload, r.reportFile, r.note,
          lastSeen, bump, r.rawJson, r.fingerprint
        );
      }
      return { inserted: false, updated: !same, tombstoned: false, row: this.toApi(this.stmtByFp.get(r.fingerprint)) };
    }
    const res = this.stmtInsert.run(
      r.fingerprint, r.host, r.origin, r.route, r.routeKey, r.findingId,
      r.type, r.source, r.sink, r.severity, r.confidence, r.status,
      r.executionStatus, r.payload, r.reportFile, r.note, r.at, r.at, r.rawJson
    );
    const id = Number(res.lastInsertRowid);
    return { inserted: true, updated: false, tombstoned: false, row: this.toApi(this.stmtById.get(id)) };
  }

  upsertMany(findings, opts) {
    const out = { inserted: [], updated: 0, tombstoned: 0 };
    for (const f of findings || []) {
      const r = this.upsert(f, opts);
      if (r.inserted && r.row) out.inserted.push(r.row);
      else if (r.tombstoned) out.tombstoned++;
      else if (r.updated) out.updated++;
    }
    return out;
  }

  parseRaw(row) {
    let raw = null;
    try { raw = JSON.parse(row.raw_json || 'null'); } catch (e) {}
    return raw && typeof raw === 'object' ? raw : {};
  }

  listForResults() {
    const rows = this.db.prepare('SELECT * FROM findings ORDER BY last_seen DESC, id DESC').all();
    return rows.map((row) => {
      const src = this.parseRaw(row);
      const out = Object.assign({}, src, {
        id: row.finding_id || src.id || ('DB-' + row.id),
        dbId: Number(row.id),
        fingerprint: row.fingerprint,
        host: row.host || src.host || '',
        origin: row.origin || '',
        route: row.route || src.route || '',
        routeKey: row.route_key || '',
        type: row.type || src.type || '',
        source: row.source || src.source || '',
        sink: row.sink || src.sink || '',
        severity: row.severity || src.severity || 'medium',
        confidence: row.confidence || src.confidence || '',
        status: row.status || src.status || '',
        payload: row.payload || src.payload || '',
        reportFile: row.report_file || src.reportFile || '',
        note: row.note || src.note || '',
        firstSeen: row.first_seen,
        lastSeen: row.last_seen,
        seenCount: Number(row.seen_count || 1),
        at: Date.parse(row.last_seen) || (Number(src.at) || 0),
        fromDb: true
      });
      if (!out.execution && row.execution_status) {
        out.execution = { status: row.execution_status };
      }
      return out;
    });
  }

  toApi(row) {
    if (!row) return null;
    const id = Number(row.id);
    const src = this.parseRaw(row);
    return {
      id: id,
      code: row.finding_id || ('DB-' + String(id).padStart(4, '0')),
      findingId: row.finding_id || '',
      fingerprint: row.fingerprint,
      host: row.host || '',
      origin: row.origin || '',
      route: row.route || '',
      routeKey: row.route_key || '',
      type: row.type || '',
      source: row.source || '',
      sink: row.sink || '',
      severity: row.severity || '',
      confidence: row.confidence || '',
      status: row.status || '',
      executionStatus: row.execution_status || '',
      execution: src.execution || (row.execution_status ? { status: row.execution_status } : null),
      evidence: src.evidence || null,
      payload: row.payload || '',
      reportFile: row.report_file || '',
      note: row.note || '',
      firstSeen: row.first_seen,
      lastSeen: row.last_seen,
      seenCount: Number(row.seen_count || 1)
    };
  }

  _where(opts) {
    const o = opts || {};
    const where = [];
    const args = [];
    const q = String(o.q || '').trim();
    if (q) {
      const like = '%' + q + '%';
      where.push('(route LIKE ? OR source LIKE ? OR sink LIKE ? OR type LIKE ? OR host LIKE ? OR finding_id LIKE ? OR status LIKE ? OR payload LIKE ?)');
      args.push(like, like, like, like, like, like, like, like);
    }
    if (o.host) { where.push('host = ?'); args.push(String(o.host)); }
    if (o.type === 'xss' || o.type === 'domxss') where.push("type LIKE 'DOM XSS%'");
    else if (o.type === 'cspt') where.push("type LIKE 'CSPT%'");
    return { sql: where.length ? ' WHERE ' + where.join(' AND ') : '', args: args };
  }

  list(opts) {
    const o = opts || {};
    const w = this._where(o);
    const limit = Math.max(1, Math.min(1000, Number(o.limit) || 200));
    const offset = Math.max(0, Number(o.offset) || 0);
    const rows = this.db.prepare(
      'SELECT * FROM findings' + w.sql + ' ORDER BY last_seen DESC, id DESC LIMIT ? OFFSET ?'
    ).all(...w.args.concat([limit, offset]));
    return rows.map((r) => this.toApi(r));
  }

  count(opts) {
    const o = opts || {};
    const w = this._where(o);
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM findings' + w.sql).get(...w.args);
    return Number(row && row.n || 0);
  }

  stats() {
    const one = (sql) => Number((this.db.prepare(sql).get() || {}).n || 0);
    const last = this.db.prepare('SELECT last_seen FROM findings ORDER BY last_seen DESC LIMIT 1').get();
    const today = isoNow().slice(0, 10);
    const todayCount = Number((this.db.prepare('SELECT COUNT(*) AS n FROM findings WHERE substr(first_seen,1,10) = ?').get(today) || {}).n || 0);
    return {
      total: one('SELECT COUNT(*) AS n FROM findings'),
      hosts: one('SELECT COUNT(DISTINCT host) AS n FROM findings'),
      origins: one('SELECT COUNT(DISTINCT origin) AS n FROM findings'),
      routes: one('SELECT COUNT(DISTINCT route_key) AS n FROM findings'),
      xss: one("SELECT COUNT(*) AS n FROM findings WHERE type LIKE 'DOM XSS%'"),
      cspt: one("SELECT COUNT(*) AS n FROM findings WHERE type LIKE 'CSPT%'"),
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
    return this.toApi(this.stmtById.get(Number(id)));
  }

  remove(id) {
    const row = this.stmtById.get(Number(id));
    if (!row) return null;
    this._tombstone(row.fingerprint);
    this.db.prepare('DELETE FROM findings WHERE id = ?').run(Number(id));
    return this.toApi(row);
  }

  removeByReportFile(file) {
    const rel = String(file || '').replace(/\\/g, '/');
    if (!rel) return 0;
    let rows = this.db.prepare('SELECT * FROM findings WHERE report_file = ?').all(rel);
    if (!rows.length) {
      const m = /^([^/]+)\/findings\/([^/]+)\.md$/i.exec(rel);
      if (m) rows = this.db.prepare('SELECT * FROM findings WHERE host = ? AND finding_id = ?').all(m[1], m[2]);
    }
    for (const row of rows) {
      this._tombstone(row.fingerprint);
      this.db.prepare('DELETE FROM findings WHERE id = ?').run(Number(row.id));
    }
    return rows.length;
  }

  _tombstone(fingerprint) {
    try { this.stmtTomb.run(fingerprint, isoNow()); } catch (e) {}
  }

  clearAll() {
    const rows = this.db.prepare('SELECT fingerprint FROM findings').all();
    for (const row of rows) this._tombstone(row.fingerprint);
    this.db.prepare('DELETE FROM findings').run();
    return rows.length;
  }

  exportAll() {
    return this.db.prepare('SELECT * FROM findings ORDER BY id ASC').all().map((r) => this.toApi(r));
  }
}

module.exports = { FindingStore, DEFAULT_FILE, findingFingerprint, cleanRoute, routeIdentity };
