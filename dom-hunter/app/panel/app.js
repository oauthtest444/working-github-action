(() => {
  let state = null;
  let selectedId = null;
  let tab = 'sources';
  let toastTimer = null;
  let srcSelScope = '';
  const srcSelected = new Set();

  // report browser
  let tree = null;
  let treeLoading = false;
  let lastTreeAt = 0;
  let repSel = '';
  let repText = '';
  let repEditing = false;
  let repLoading = false;

  // results view
  let viewMode = 'live';
  let rsub = 'routes';
  let rq = '';
  let resultsSig = '';

  // database view
  const db = { data: null, q: '', host: '', type: '', open: {}, sig: '', timer: null, loading: false };
  let lastDbFetch = 0;

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function toast(msg) {
    const t = $('toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 2600);
  }

  async function api(path, body) {
    const r = await fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {})
    });
    return r.json();
  }

  /* ---------- markdown preview ---------- */

  function splitRow(line) {
    const s = line.trim().replace(/^\|/, '').replace(/\|$/, '');
    const cells = [];
    let cur = '';
    for (let i = 0; i < s.length; i++) {
      if (s[i] === '\\' && s[i + 1] === '|') { cur += '|'; i++; continue; }
      if (s[i] === '|') { cells.push(cur); cur = ''; continue; }
      cur += s[i];
    }
    cells.push(cur);
    return cells.map((c) => c.trim());
  }

  function inlineMd(s) {
    const codes = [];
    s = String(s).replace(/`([^`]+)`/g, (m, c) => {
      codes.push(c);
      return '\u0001' + (codes.length - 1) + '\u0001';
    });
    s = esc(s);
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, t, u) => {
      const safe = /^https?:\/\//i.test(u) ? u : '';
      return safe ? '<a href="' + safe + '" target="_blank" rel="noreferrer">' + t + '</a>' : m;
    });
    s = s.replace(/\u0001(\d+)\u0001/g, (m, i) => '<code>' + esc(codes[Number(i)]) + '</code>');
    return s;
  }

  function mdToHtml(src) {
    const lines = String(src || '').replace(/\r\n/g, '\n').split('\n');
    const out = [];
    let list = null;
    let para = [];
    let inTable = false;

    const flushPara = () => {
      if (!para.length) return;
      out.push('<p>' + inlineMd(para.join(' ')) + '</p>');
      para = [];
    };
    const closeList = () => {
      if (!list) return;
      out.push('</' + list + '>');
      list = null;
    };
    const closeTable = () => {
      if (!inTable) return;
      out.push('</tbody></table>');
      inTable = false;
    };
    const flushAll = () => { flushPara(); closeList(); closeTable(); };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      if (/^\s*```/.test(line)) {
        flushAll();
        const buf = [];
        i++;
        while (i < lines.length && !/^\s*```/.test(lines[i])) { buf.push(lines[i]); i++; }
        out.push('<pre><code>' + esc(buf.join('\n')) + '</code></pre>');
        continue;
      }

      if (line.indexOf('|') !== -1 && i + 1 < lines.length &&
          /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(lines[i + 1]) && lines[i + 1].indexOf('-') !== -1) {
        flushAll();
        out.push('<table><thead><tr>' + splitRow(line).map((c) => '<th>' + inlineMd(c) + '</th>').join('') + '</tr></thead><tbody>');
        inTable = true;
        i++;
        continue;
      }

      if (inTable) {
        if (line.indexOf('|') !== -1) {
          out.push('<tr>' + splitRow(line).map((c) => '<td>' + inlineMd(c) + '</td>').join('') + '</tr>');
          continue;
        }
        closeTable();
      }

      const h = /^(#{1,6})\s+(.*)$/.exec(line);
      if (h) {
        flushAll();
        const n = h[1].length;
        out.push('<h' + n + '>' + inlineMd(h[2]) + '</h' + n + '>');
        continue;
      }

      if (/^\s*(---|\*\*\*|___)\s*$/.test(line)) { flushAll(); out.push('<hr>'); continue; }

      if (/^\s*[-*]\s+/.test(line)) {
        flushPara(); closeTable();
        if (list !== 'ul') { closeList(); out.push('<ul>'); list = 'ul'; }
        out.push('<li>' + inlineMd(line.replace(/^\s*[-*]\s+/, '')) + '</li>');
        continue;
      }

      if (/^\s*\d+\.\s+/.test(line)) {
        flushPara(); closeTable();
        if (list !== 'ol') { closeList(); out.push('<ol>'); list = 'ol'; }
        out.push('<li>' + inlineMd(line.replace(/^\s*\d+\.\s+/, '')) + '</li>');
        continue;
      }

      if (/^\s*>\s?/.test(line)) {
        flushAll();
        out.push('<blockquote>' + inlineMd(line.replace(/^\s*>\s?/, '')) + '</blockquote>');
        continue;
      }

      if (!line.trim()) { flushPara(); closeList(); closeTable(); continue; }

      flushPara();
      para.push(line.trim());
    }

    flushAll();
    return out.join('\n');
  }

  /* ---------- report browser ---------- */

  function reportKind(name) {
    if (/^CSPT/i.test(name)) return ' cspt';
    if (/^DOMXSS/i.test(name)) return ' xss';
    return '';
  }

  // Only confirmed findings are listed in the tree; unconfirmed flow reports stay on disk.
  function confirmedFindings(host) {
    return (host.findings || []).filter((f) => f.confirmedFinding);
  }

  function paintTree() {
    const box = $('sideReports');
    if (!box) return;
    const rootLabel = $('repRootLabel');
    if (rootLabel) rootLabel.textContent = (tree && tree.root) || 'reports';
    if (!tree) { box.innerHTML = '<div class="tree-empty">loading…</div>'; return; }
    if (tree.error) { box.innerHTML = '<div class="tree-empty">' + esc(tree.error) + '</div>'; return; }

    // preserve open/closed state across redraws
    const open = {};
    box.querySelectorAll('details[data-key]').forEach((d) => { open[d.dataset.key] = d.open; });
    const isOpen = (key, def) => (open[key] === undefined ? def : open[key]);

    const fileRow = (f, extra) => {
      if (!f) return '';
      const sel = f.file === repSel ? ' sel' : '';
      return '<div class="tree-file' + reportKind(f.name) + (extra ? ' ' + extra : '') + sel + '" data-file="' + esc(f.file) + '" title="' + esc(f.title || f.file) + '">' +
        '<span class="fname">' + esc(f.name) + '</span>' +
        '</div>';
    };
    const folder = (label, key, files, def) => {
      if (!files || !files.length) return '';
      return '<details class="tree-folder" data-key="' + esc(key) + '"' + (isOpen(key, def) ? ' open' : '') + '>' +
        '<summary>' + esc(label) + ' <span class="count">' + files.length + '</span></summary>' +
        files.map((f) => fileRow(f)).join('') +
        '</details>';
    };

    let html = '';
    for (const f of tree.files || []) html += fileRow(f, 'root-file');
    for (const h of tree.hosts || []) {
      const key = 'h:' + h.host;
      const confirmed = confirmedFindings(h);
      html += '<details class="tree-host" data-key="' + esc(key) + '"' + (isOpen(key, true) ? ' open' : '') + '>' +
        '<summary><span class="hname">' + esc(h.host) + '</span>' +
        (h.confirmed != null ? ' <span class="tag-ok">' + esc(h.confirmed) + '</span>' : '') +
        '</summary>' +
        fileRow(h.summary, 'summary-file') +
        folder('findings', 'f:' + h.host + '/findings', confirmed, true) +
        (h.routes && h.routes.length
          ? '<details class="tree-folder routes-folder" data-key="r:' + esc(h.host) + '"' + (isOpen('r:' + h.host, false) ? ' open' : '') + '>' +
            '<summary>route reports <span class="count">' + h.routes.length + '</span></summary>' +
            h.routes.map((f) => fileRow(f)).join('') +
            '</details>'
          : '') +
        '</details>';
    }
    box.innerHTML = html || '<div class="tree-empty">No reports yet — run a scan.</div>';
  }

  function repCrumbHtml(file) {
    const parts = String(file || '').split('/').filter(Boolean);
    const bits = ['<span class="crumb-root">reports</span>'];
    parts.forEach((p, i) => {
      const last = i === parts.length - 1;
      bits.push('<span class="crumb-sep">/</span>');
      bits.push('<span class="crumb' + (last ? ' last' : '') + '">' + esc(p) + '</span>');
    });
    return bits.join('');
  }

  function paintTools() {
    const t = $('repTools');
    if (!t) return;
    if (!repSel) { t.innerHTML = ''; return; }
    const raw = '/api/report?file=' + encodeURIComponent(repSel);
    t.innerHTML = (repEditing
      ? '<button data-act="save" class="active">save</button><button data-act="cancel" class="ghost">cancel</button>'
      : '<button data-act="edit" class="ghost">edit</button>' +
        '<button data-act="copy" class="ghost">copy</button>' +
        '<a class="btnlink" href="' + raw + '" target="_blank" rel="noreferrer">raw</a>' +
        '<button data-act="delete" class="danger-ghost">delete</button>');
  }

  function paintBody() {
    const b = $('repBody');
    if (!b) return;
    if (!repSel) {
      b.innerHTML = '<div class="rep-welcome">' +
        '<div class="welcome-k">Reports</div>' +
        '<h2>Pick a file on the left</h2>' +
        '<p>Browse a host → findings → report. Files open here in a full-window Markdown view.</p>' +
        '<p class="welcome-path">' + esc((tree && tree.root) || 'report folder') + '</p>' +
        '<p class="welcome-hint">Edit, copy, raw and delete act on the real file on disk.</p>' +
        '</div>';
      return;
    }
    if (repLoading) { b.innerHTML = '<div class="empty">loading…</div>'; return; }
    if (repEditing) {
      b.innerHTML = '<div class="rep-edit"><textarea id="repEditor" spellcheck="false"></textarea>' +
        '<div class="hint">Save writes this file to disk. Auto-generated reports can be rewritten by the next scan.</div></div>';
      const ta = $('repEditor');
      if (ta) { ta.value = repText || ''; ta.focus(); }
      return;
    }
    b.innerHTML = repText
      ? '<div class="md">' + mdToHtml(repText) + '</div>'
      : '<div class="empty">empty report</div>';
  }

  function paintReport() {
    const crumb = $('repCrumb');
    if (crumb) crumb.innerHTML = repSel ? repCrumbHtml(repSel) : '';
    paintTools();
    paintBody();
    paintTree();
  }

  function setReportMode(on) {
    document.body.classList.toggle('report-mode', !!on);
    if (on) {
      const v = $('reportView');
      if (v) v.classList.add('open');
    } else {
      const v = $('reportView');
      if (v) v.classList.remove('open');
    }
  }

  async function loadTree(keep) {
    if (treeLoading) return;
    treeLoading = true;
    lastTreeAt = Date.now();
    if (!keep) { repSel = ''; repText = ''; repEditing = false; }
    try {
      const r = await fetch('/api/tree', { cache: 'no-store' });
      tree = await r.json();
    } catch (e) {
      toast('report tree failed to load');
    }
    treeLoading = false;
    paintTree();
    if (state) renderSummary();
    resultsSig = '';
    if (viewMode === 'results') renderResults();
    if (viewMode === 'database') { db.sig = ''; loadDb(false); }
    if (repSel) paintReport();
  }

  async function openReport(file, edit) {
    if (repEditing && repSel && !confirm('Discard unsaved changes in ' + repSel + '?')) return;
    repSel = file;
    repText = '';
    repEditing = !!edit;
    repLoading = true;
    setReportMode(true);
    paintReport();
    try {
      const r = await fetch('/api/file?file=' + encodeURIComponent(file), { cache: 'no-store' });
      const j = await r.json();
      if (!j.ok) throw new Error(j.error || 'not found');
      repText = String(j.text || '');
    } catch (e) {
      toast('open failed: ' + e.message);
      repEditing = false;
      repSel = '';
      repText = '';
      repLoading = false;
      setReportMode(false);
      paintReport();
      return;
    }
    repLoading = false;
    paintReport();
  }

  function closeReport() {
    if (repEditing && repSel && !confirm('Discard unsaved changes?')) return false;
    repEditing = false;
    repSel = '';
    repText = '';
    setReportMode(false);
    return true;
  }

  async function copyText(text, label) {
    const okMsg = label || 'copied markdown';
    try {
      const r = await api('/api/clipboard', { text: text || '' });
      if (r.ok) { toast(okMsg); return; }
    } catch (e) {}
    try { await navigator.clipboard.writeText(text || ''); toast(okMsg); return; } catch (e) {}
    const ta = document.createElement('textarea');
    ta.value = text || '';
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e) {}
    ta.remove();
    toast(ok ? okMsg : 'copy failed');
  }

  async function onReportTool(e) {
    const btn = e.target.closest('button[data-act]');
    if (!btn || !repSel) return;
    const act = btn.dataset.act;

    if (act === 'edit') { repEditing = true; paintTools(); paintBody(); return; }
    if (act === 'cancel') { repEditing = false; paintTools(); paintBody(); return; }

    if (act === 'save') {
      const ta = $('repEditor');
      if (!ta) return;
      btn.disabled = true;
      const r = await api('/api/file/save', { file: repSel, text: ta.value });
      btn.disabled = false;
      if (!r.ok) return toast('save failed: ' + (r.error || 'unknown'));
      repText = ta.value;
      repEditing = false;
      paintTools(); paintBody();
      toast('saved ' + repSel);
      loadTree(true);
      return;
    }

    if (act === 'copy') { await copyText(repText); return; }

    if (act === 'delete') {
      const root = (tree && tree.root) || 'the report folder';
      if (!confirm('Delete ' + repSel + ' from disk?\n\nThis removes the file inside ' + root + '. This cannot be undone.')) return;
      btn.disabled = true;
      const r = await api('/api/file/delete', { file: repSel });
      btn.disabled = false;
      if (!r.ok) return toast('delete failed: ' + (r.error || 'unknown'));
      toast('deleted ' + repSel);
      repSel = '';
      repText = '';
      repEditing = false;
      setReportMode(false);
      await loadTree(false);
    }
  }

  /* ---------- live scan state ---------- */

  function connect() {
    const ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
    ws.onmessage = (e) => {
      let m;
      try { m = JSON.parse(e.data); } catch (err) { return; }
      if (m.type === 'state') { state = m.state; render(); }
    };
    ws.onclose = () => setTimeout(connect, 1500);
  }

  function selectedPage() {
    if (!state || !state.pages.length) return null;
    return state.pages.find((p) => p.id === selectedId) || state.pages[0];
  }

  function isConfirmed(f) {
    const t = String(f.type || '');
    if (t.indexOf('CSPT') === 0) {
      // Disk report fallback: confirmed report files carry Status: CONFIRMED.
      if (String(f.status || '') === 'CONFIRMED') return true;
      const ev = f.evidence || {};
      const taint = String(ev.taint || '');
      const marker = String(ev.marker || '');
      if (!marker) return false;
      if (taint !== 'marker' && taint !== 'variant' && taint !== 'driver-marker') return false;
      return /^request path:\s*(POST|PUT|PATCH|DELETE)\b/i.test(String(f.sink || ''));
    }
    if (t.indexOf('DOM XSS') === 0) return !!(f.execution && f.execution.status === 'confirmed');
    return false;
  }

  /* ---------- results: findings by route / origin ---------- */

  function hostOfRoute(u) {
    try { return new URL(String(u)).hostname; } catch (e) { return ''; }
  }

  function routeKeyFull(u) {
    try { const x = new URL(String(u)); return x.origin + x.pathname + x.search + (x.hash || ''); } catch (e) { return String(u || ''); }
  }

  function originOfRoute(u) {
    try { return new URL(String(u)).origin; } catch (e) { return 'unknown'; }
  }

  function routePath(u) {
    try {
      const x = new URL(String(u));
      return { host: x.host, path: x.pathname + (x.search ? '?' + x.search.slice(1, 80) : '') + (x.hash || '') };
    } catch (e) { return { host: '', path: String(u || '') }; }
  }

  function routeSlug(u) {
    try {
      const x = new URL(String(u));
      let s = (x.pathname || '/').replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
      if (!s) s = 'root';
      if (x.hash && x.hash.length > 2) s += '-' + x.hash.slice(1, 40).replace(/[^a-zA-Z0-9._-]+/g, '-');
      return s.slice(0, 120);
    } catch (e) { return 'route'; }
  }

  function hostTree(host) {
    const want = String(host || '').toLowerCase();
    for (const h of (tree && tree.hosts) || []) {
      if (String(h.host || '').toLowerCase() === want) return h;
    }
    return null;
  }

  function hostReportFile(host) {
    const h = hostTree(host);
    return h && h.summary ? h.summary.file : '';
  }

  function findingReportFile(f) {
    if (f.reportFile) return f.reportFile;
    const h = hostTree(f.host || hostOfRoute(f.route));
    if (h) {
      const name = String(f.id || '');
      const hit = (h.findings || []).find((x) => x.name === name);
      if (hit) return hit.file;
    }
    return reportFile(f);
  }

  function routeReportFile(route) {
    const h = hostTree(hostOfRoute(route));
    if (!h) return '';
    const slug = routeSlug(route);
    const hit = (h.routes || []).find((x) => x.name === slug);
    return hit ? hit.file : '';
  }

  function findingKey(f) {
    return [f.route || '', f.id || '', f.source || '', f.sink || ''].join('|');
  }

  function findingByKey(key) {
    if (!state) return null;
    return state.findings.find((f) => isConfirmed(f) && findingKey(f) === key) || null;
  }

  function sortFindings(rows) {
    return rows.slice().sort((a, b) =>
      (isConfirmed(b) ? 1 : 0) - (isConfirmed(a) ? 1 : 0) ||
      String(a.id || '').localeCompare(String(b.id || '')) ||
      String(a.source || '').localeCompare(String(b.source || '')));
  }

  function routeGroups() {
    if (!state) return [];
    const map = new Map();
    for (const f of state.findings) {
      if (!isConfirmed(f)) continue;
      const route = f.route || (f.host ? 'https://' + f.host + '/' : '');
      if (!route) continue;
      const key = routeKeyFull(route);
      let g = map.get(key);
      if (!g) { g = { key, route, origin: originOfRoute(route), host: f.host || hostOfRoute(route), findings: [] }; map.set(key, g); }
      g.findings.push(f);
    }
    let out = Array.from(map.values());
    if (rq) {
      out = out.filter((g) => (g.route + ' ' + g.origin + ' ' + JSON.stringify(g.findings)).toLowerCase().indexOf(rq) !== -1);
    }
    for (const g of out) {
      g.findings = sortFindings(g.findings);
      g.confirmed = g.findings.filter(isConfirmed).length;
    }
    out.sort((a, b) => String(a.origin).localeCompare(String(b.origin)) || String(a.route).localeCompare(String(b.route)));
    return out;
  }

  function originGroups() {
    const routes = routeGroups();
    const map = new Map();
    for (const r of routes) {
      let g = map.get(r.origin);
      if (!g) { g = { origin: r.origin, host: r.host, routes: [], findings: [] }; map.set(r.origin, g); }
      g.routes.push(r);
      g.findings = g.findings.concat(r.findings);
    }
    const out = Array.from(map.values());
    for (const g of out) {
      g.confirmed = g.findings.filter(isConfirmed).length;
      g.routes.sort((a, b) => String(a.route).localeCompare(String(b.route)));
    }
    out.sort((a, b) => a.origin.localeCompare(b.origin));
    return out;
  }

  function findingText(f) {
    const e = f.execution || {};
    const lines = [
      '# ' + (f.id || 'finding') + ' — ' + (f.type || ''),
      'Route: ' + (f.route || ''),
      'Flow: ' + (f.source || '') + ' -> ' + (f.sink || ''),
      'Status: ' + (f.status || ''),
      'Confidence: ' + (f.confidence || '')
    ];
    if (e.verdict) lines.push('Verdict: ' + e.verdict);
    if (e.payload) lines.push('Payload: ' + e.payload);
    if (e.sentinel) lines.push('Sentinel: ' + e.sentinel);
    return lines.join('\n');
  }

  function routeText(route) {
    const key = routeKeyFull(route);
    const rows = state.findings.filter((f) => isConfirmed(f) && routeKeyFull(f.route || (f.host ? 'https://' + f.host + '/' : '')) === key);
    return '# Route ' + route + '\n\n' + sortFindings(rows).map(findingText).join('\n\n');
  }

  function originText(origin) {
    const rows = state.findings.filter((f) => isConfirmed(f) && originOfRoute(f.route || (f.host ? 'https://' + f.host + '/' : '')) === origin);
    return '# Origin ' + origin + '\n\n' + sortFindings(rows).map(findingText).join('\n\n');
  }

  function findingRow(f) {
    const conf = isConfirmed(f);
    const file = findingReportFile(f);
    const status = String(f.status || '').split('—')[0].trim();
    return '<tr>' +
      '<td><div class="mono">' + esc(f.id || '—') + '</div><span class="sev ' + (conf ? 'confirmed' : 'flow') + '">' + (conf ? 'confirmed' : 'flow only') + '</span></td>' +
      '<td>' + esc(f.type || '') + '</td>' +
      '<td><div class="mono">' + esc(f.source || '') + '</div><span class="muted">→</span> <code>' + esc(f.sink || '') + '</code></td>' +
      '<td><div class="muted">' + esc(f.confidence || '') + ' confidence</div><div class="muted">' + esc(status) + '</div></td>' +
      '<td><div class="actbar">' +
        (file ? '<button class="mini ghost" data-open-report="' + esc(file) + '">report</button>' +
                '<button class="mini ghost" data-edit-report="' + esc(file) + '">edit</button>' : '') +
        '<button class="mini ghost" data-copy-finding="' + esc(findingKey(f)) + '">copy</button>' +
      '</div></td></tr>';
  }

  function reportActions(file) {
    if (!file) return '';
    return '<button class="mini ghost" data-open-report="' + esc(file) + '">report</button>' +
      '<button class="mini ghost" data-edit-report="' + esc(file) + '">edit</button>' +
      '<button class="mini ghost" data-copy-report="' + esc(file) + '">copy md</button>';
  }

  function routeActions(route) {
    const file = routeReportFile(route);
    return '<span class="actbar">' + reportActions(file) +
      '<button class="mini ghost" data-copy-route="' + esc(route) + '">copy flows</button></span>';
  }

  function renderRoutes(pane, groups) {
    let confirmed = 0, total = 0;
    const origins = new Set();
    for (const g of groups) { confirmed += g.confirmed; total += g.findings.length; origins.add(g.origin); }
    let html = '<div class="res-stats">' +
      '<div class="stat ok"><b>' + confirmed + '</b><span>confirmed</span></div>' +
      '<div class="stat"><b>' + total + '</b><span>findings</span></div>' +
      '<div class="stat accent"><b>' + groups.length + '</b><span>routes</span></div>' +
      '<div class="stat"><b>' + origins.size + '</b><span>origins</span></div>' +
      '</div>';
    if (!groups.length) {
      pane.innerHTML = html + '<div class="results-empty">' + (rq ? 'No findings match the filter.' : 'No findings yet.<br>Confirmed DOM XSS flows appear here after a scan.') + '</div>';
      return;
    }
    html += groups.map((g) => {
      const d = routePath(g.route);
      return '<div class="result-card">' +
        '<div class="hd"><span class="host">' + esc(d.host) + '</span>' +
        '<span class="rpath" title="' + esc(g.route) + '">' + esc(d.path) + '</span>' +
        '<span class="orig-chip">' + esc(g.origin) + '</span>' +
        '<span class="count-chip">' + g.confirmed + ' confirmed</span>' +
        (g.findings.length !== g.confirmed ? '<span class="count-chip soft">' + g.findings.length + ' findings</span>' : '') +
        '<div class="grow"></div>' + routeActions(g.route) + '</div>' +
        '<table><thead><tr><th>finding</th><th>type</th><th>source → sink</th><th>status</th><th>actions</th></tr></thead><tbody>' +
        g.findings.map(findingRow).join('') + '</tbody></table></div>';
    }).join('');
    pane.innerHTML = html;
  }

  function renderOrigins(pane, groups) {
    let confirmed = 0, routes = 0;
    for (const g of groups) { confirmed += g.confirmed; routes += g.routes.length; }
    let html = '<div class="res-stats">' +
      '<div class="stat ok"><b>' + confirmed + '</b><span>confirmed</span></div>' +
      '<div class="stat accent"><b>' + groups.length + '</b><span>origins</span></div>' +
      '<div class="stat"><b>' + routes + '</b><span>routes</span></div>' +
      '</div>';
    if (!groups.length) {
      pane.innerHTML = html + '<div class="results-empty">' + (rq ? 'No findings match the filter.' : 'No findings yet.<br>Confirmed DOM XSS flows appear here after a scan.') + '</div>';
      return;
    }
    html += groups.map((g) => {
      const hostFile = hostReportFile(g.host);
      let card = '<div class="result-card"><div class="hd"><b class="mono">' + esc(g.origin) + '</b>' +
        '<span class="count-chip">' + g.confirmed + ' confirmed</span>' +
        '<span class="muted">' + g.routes.length + ' route' + (g.routes.length === 1 ? '' : 's') + '</span>' +
        '<div class="grow"></div><span class="actbar">' + reportActions(hostFile) +
        '<button class="mini ghost" data-copy-origin="' + esc(g.origin) + '">copy flows</button></span></div>';
      for (const r of g.routes) {
        card += '<div class="route-sub"><div class="sub-hd"><span class="rlabel" title="' + esc(r.route) + '">' + esc(routePath(r.route).path) + '</span>' +
          '<span class="muted">' + r.confirmed + ' confirmed</span>' + routeActions(r.route) + '</div>' +
          '<table><thead><tr><th>finding</th><th>type</th><th>source → sink</th><th>status</th><th>actions</th></tr></thead><tbody>' +
          r.findings.map(findingRow).join('') + '</tbody></table></div>';
      }
      return card + '</div>';
    }).join('');
    pane.innerHTML = html;
  }

  function renderResults() {
    if (!state) return;
    const routes = routeGroups();
    const origins = originGroups();
    const sig = JSON.stringify({ rsub, rq, routes, origins, hosts: (tree && tree.hosts ? tree.hosts.length : 0) });
    if (sig === resultsSig) return;
    resultsSig = sig;
    const visible = state.findings.filter(isConfirmed);
    const total = visible.length;
    const confirmed = total;
    const info = $('resultsInfo');
    if (info) info.textContent = confirmed + ' confirmed · ' + routes.length + ' route' + (routes.length === 1 ? '' : 's');
    const routesPane = $('rsub-routes');
    const originsPane = $('rsub-origins');
    if (routesPane) routesPane.style.display = rsub === 'routes' ? 'block' : 'none';
    if (originsPane) originsPane.style.display = rsub === 'origins' ? 'block' : 'none';
    if (rsub === 'routes' && routesPane) renderRoutes(routesPane, routes);
    if (rsub === 'origins' && originsPane) renderOrigins(originsPane, origins);
  }

  function setRSub(name) {
    rsub = name === 'origins' ? 'origins' : 'routes';
    document.querySelectorAll('#resultsTabs button').forEach((b) => b.classList.toggle('active', b.dataset.rsub === rsub));
    resultsSig = '';
    renderResults();
  }

  function setViewMode(mode) {
    viewMode = mode === 'results' ? 'results' : (mode === 'database' ? 'database' : 'live');
    document.body.classList.toggle('results-mode', viewMode === 'results');
    document.body.classList.toggle('database-mode', viewMode === 'database');
    document.querySelectorAll('#viewswitch button').forEach((b) => b.classList.toggle('active', b.dataset.view === viewMode));
    if (viewMode === 'results') { resultsSig = ''; renderResults(); }
    if (viewMode === 'database') { db.sig = ''; lastDbFetch = 0; loadDb(true); }
    if (viewMode === 'live' && state) render();
  }

  /* ---------- database vault ---------- */

  function dbAgo(iso) {
    if (!iso) return 'never';
    const t = Date.parse(iso);
    if (!isFinite(t)) return '—';
    const s = Math.max(0, Math.floor((Date.now() - t) / 1000));
    if (s < 45) return 'just now';
    if (s < 3600) return Math.floor(s / 60) + 'm ago';
    if (s < 86400) return Math.floor(s / 3600) + 'h ago';
    if (s < 2592000) return Math.floor(s / 86400) + 'd ago';
    return new Date(t).toISOString().slice(0, 10);
  }

  function dbPathOf(u) {
    try {
      const x = new URL(String(u));
      return x.pathname + (x.search || '') + (x.hash || '');
    } catch (e) { return String(u || ''); }
  }

  function dbHostOf(u) {
    try { return new URL(String(u)).host; } catch (e) { return 'unknown'; }
  }

  function dbTypeLabel(f) {
    const t = String((f && f.type) || '');
    if (/^CSPT/i.test(t)) return 'CSPT';
    if (/^DOM XSS/i.test(t)) return 'DOM XSS';
    return t || 'finding';
  }

  function dbBadge(text, cls) {
    return '<span class="db-badge ' + (cls || 'muted') + '">' + esc(text) + '</span>';
  }

  function dbRowHtml(f) {
    const open = !!db.open[f.id];
    const host = f.host || dbHostOf(f.route);
    const path = dbPathOf(f.route);
    const typ = dbTypeLabel(f);
    const isCspt = typ === 'CSPT';
    const verdict = f.executionStatus || (f.execution && f.execution.status) || 'confirmed';
    const label = f.findingId || f.code || ('DB-' + f.id);
    let h = '<div class="db-row' + (open ? ' open' : '') + '" data-dbid="' + esc(f.id) + '">';
    h += '<div class="db-row-main" data-dbact="toggle" data-id="' + esc(f.id) + '">' +
      '<div class="db-id" title="vault row #' + esc(f.id) + '">' + esc(label) + '</div>' +
      '<div class="db-route"><div class="db-host" title="' + esc(f.origin || host) + '">' + esc(host) + '</div>' +
      '<div class="db-path" title="' + esc(f.route || '') + '">' + esc(path || '/') + '</div></div>' +
      '<div class="db-flow"><div class="pair"><code title="' + esc(f.source || '') + '">' + esc(f.source || '—') + '</code>' +
      '<span class="arrow">→</span><code title="' + esc(f.sink || '') + '">' + esc(f.sink || '—') + '</code></div>' +
      '<div class="sub">' + esc(f.type || 'finding') + ' · ' + esc(f.severity || '—') + ' · seen ' + esc(f.seenCount || 1) + '×</div></div>' +
      '<div class="db-meta">' + dbBadge('CONFIRMED', 'ok') + dbBadge(typ, isCspt ? 'warn' : 'cyan') +
      (f.reportExists ? dbBadge('report', 'muted') : '') + '</div>' +
      '<div class="db-actions">' +
      '<button class="btn-sm ghost" data-dbact="copy-url" data-id="' + esc(f.id) + '">URL</button>' +
      '<button class="btn-sm ghost" data-dbact="copy-payload" data-id="' + esc(f.id) + '">Payload</button>' +
      (f.reportExists && f.reportFile ? '<button class="btn-sm ghost" data-dbact="report" data-id="' + esc(f.id) + '">Report</button>' : '') +
      '<button class="btn-sm danger-ghost" data-dbact="delete" data-id="' + esc(f.id) + '">Delete</button>' +
      '</div></div>';
    if (open) {
      const firstSeen = f.firstSeen ? String(f.firstSeen).replace('T', ' ').slice(0, 19) + ' UTC' : '—';
      const lastSeen = f.lastSeen ? String(f.lastSeen).replace('T', ' ').slice(0, 19) + ' UTC (' + dbAgo(f.lastSeen) + ')' : '—';
      const proof = f.payload || (f.evidence && f.evidence.value) || '';
      const stack = f.evidence && f.evidence.stack ? String(f.evidence.stack) : '';
      h += '<div class="db-detail">' +
        '<div><span class="lbl">Full URL</span><div class="db-url">' + esc(f.route || '') + '</div></div>' +
        (proof ? '<div class="db-code"><div class="head"><span>proof / payload</span>' +
          '<button class="btn-sm ghost" data-dbact="copy-payload" data-id="' + esc(f.id) + '">copy</button></div>' +
          '<pre>' + esc(proof) + '</pre></div>' : '') +
        '<div class="db-detail-grid">' +
        '<div class="db-deet">Type<br><b>' + esc(f.type || '—') + '</b></div>' +
        '<div class="db-deet">Severity · confidence<br><b>' + esc((f.severity || '—') + ' · ' + (f.confidence || '—')) + '</b></div>' +
        '<div class="db-deet">Execution<br><b>' + esc(verdict) + '</b></div>' +
        '<div class="db-deet">Status<br><b>' + esc(f.status || '—') + '</b></div>' +
        '<div class="db-deet">First seen<br><b>' + esc(firstSeen) + '</b></div>' +
        '<div class="db-deet">Last seen<br><b>' + esc(lastSeen) + '</b></div>' +
        '<div class="db-deet">Report file<br><b>' + esc(f.reportFile || '—') + '</b></div>' +
        '<div class="db-deet">Seen count<br><b>' + esc(f.seenCount || 1) + '× · vault row #' + esc(f.id) + '</b></div>' +
        '<div class="db-deet">Origin<br><b>' + esc(f.origin || '—') + '</b></div>' +
        '</div>' +
        (stack ? '<div><span class="lbl">Evidence stack</span><div class="db-code"><pre>' + esc(stack) + '</pre></div></div>' : '') +
        (f.note ? '<div class="db-deet">Note<br><b>' + esc(f.note) + '</b></div>' : '') +
        '</div>';
    }
    return h + '</div>';
  }

  function renderDb() {
    const d = db.data;
    if (!d) return;
    const st = d.stats || {};
    const pathPill = $('dbPathPill');
    if (pathPill) {
      pathPill.textContent = 'SQLite · ' + (st.total || 0) + ' rows';
      pathPill.title = (d.database && d.database.path) || 'dom-hunter.db';
    }
    const syncPill = $('dbSyncPill');
    if (syncPill) { syncPill.className = 'db-pill ok'; syncPill.textContent = 'live sync'; }
    const statsBox = $('dbStats');
    if (statsBox) {
      statsBox.innerHTML =
        '<div class="db-stat green"><b>' + esc(st.total || 0) + '</b><span>Confirmed</span><i>' + esc(st.today || 0) + ' added today · ' + esc(st.origins || 0) + ' origins</i></div>' +
        '<div class="db-stat violet"><b>' + esc(st.routes || 0) + '</b><span>Routes</span><i>' + esc(st.hosts || 0) + ' hosts tracked</i></div>' +
        '<div class="db-stat"><b>' + esc(st.xss || 0) + '</b><span>DOM XSS</span><i>' + esc(st.cspt || 0) + ' CSPT observations</i></div>' +
        '<div class="db-stat amber"><b>' + (st.lastSeen ? esc(dbAgo(st.lastSeen)) : '—') + '</b><span>Last finding</span><i>' + esc((d.database && d.database.file) || 'dom-hunter.db') + '</i></div>';
    }
    const hostSel = $('dbHost');
    if (hostSel) {
      const cur = db.host;
      hostSel.innerHTML = '<option value="">All hosts</option>' + (d.hosts || []).map((h) =>
        '<option value="' + esc(h.host) + '">' + esc(h.host) + ' (' + esc(h.total) + ')</option>').join('');
      hostSel.value = cur;
    }
    const typeSel = $('dbType');
    if (typeSel) typeSel.value = db.type;
    const rows = d.findings || [];
    const list = $('dbList');
    if (list) {
      list.innerHTML = rows.length ? rows.map(dbRowHtml).join('') :
        '<div class="db-empty"><b>' + (st.total ? 'No findings match the filters' : 'The vault is empty') + '</b>' +
        (st.total ? 'Clear the search or filters to see all stored findings.' : 'Confirmed DOM XSS flows and CSPT observations sync here automatically from the live scanner and saved reports.') + '</div>';
    }
    const info = $('dbInfo');
    if (info) {
      info.textContent = 'Showing ' + rows.length + ' of ' + (d.total == null ? rows.length : d.total) +
        (d.filtered !== rows.length ? ' (filtered ' + d.filtered + ')' : '') + ' · updated ' + new Date().toLocaleTimeString();
    }
  }

  function loadDb(force) {
    if (!force && viewMode !== 'database') return Promise.resolve();
    lastDbFetch = Date.now();
    const qs = '?q=' + encodeURIComponent(db.q) + '&host=' + encodeURIComponent(db.host) +
      '&type=' + encodeURIComponent(db.type) + '&limit=500';
    if (!db.data) { const list = $('dbList'); if (list) list.innerHTML = '<div class="db-empty"><b>Loading vault…</b>Reading SQLite findings.</div>'; }
    return fetch('/api/db/findings' + qs, { cache: 'no-store' }).then((r) => r.json()).then((d) => {
      if (!d || !d.ok) throw new Error((d && d.error) || 'database unavailable');
      const sig = JSON.stringify([d.stats, d.hosts, d.findings, d.database]);
      db.data = d;
      if (sig === db.sig && !force) return;
      db.sig = sig;
      renderDb();
    }).catch((e) => {
      if (viewMode !== 'database') return;
      const list = $('dbList');
      if (list) list.innerHTML = '<div class="db-empty"><b>Database unavailable</b>' + esc(e.message || 'request failed') + '</div>';
      const info = $('dbInfo');
      if (info) info.textContent = 'offline';
      const pill = $('dbPathPill');
      if (pill) { pill.className = 'db-pill bad'; pill.textContent = 'SQLite offline'; }
    });
  }

  function dbFind(id) {
    const rows = (db.data && db.data.findings) || [];
    for (const row of rows) if (String(row.id) === String(id)) return row;
    return null;
  }

  function dbAct(btn) {
    const act = btn.dataset.dbact;
    const id = btn.dataset.id;
    const f = dbFind(id);
    if (act === 'toggle') {
      if (!f) return;
      if (db.open[f.id]) delete db.open[f.id]; else db.open[f.id] = true;
      renderDb();
      return;
    }
    if (!f) return;
    if (act === 'copy-url') { copyText(f.route || '', 'copied full URL'); return; }
    if (act === 'copy-payload') {
      const text = f.payload || (f.evidence && f.evidence.value) || f.route || '';
      copyText(text, f.payload ? 'copied payload' : 'copied proof URL');
      return;
    }
    if (act === 'report') {
      if (!f.reportFile) return toast('no report file');
      openReport(f.reportFile);
      return;
    }
    if (act === 'delete') {
      const label = f.findingId || f.code || ('row #' + f.id);
      if (!confirm('Delete ' + label + ' from the database vault?\n\nThis removes the row and tombstones the observation. Saved Markdown reports on disk are kept.')) return;
      btn.disabled = true;
      api('/api/db/delete', { id: f.id }).then((r) => {
        if (!r.ok) { toast('delete failed: ' + (r.error || 'unknown')); btn.disabled = false; return; }
        delete db.open[f.id];
        db.sig = '';
        resultsSig = '';
        toast('deleted ' + label + ' from vault');
        return loadDb(true);
      }).catch((e) => { toast('delete failed: ' + e.message); btn.disabled = false; });
    }
  }

  async function copyReport(file) {
    try {
      const r = await fetch('/api/file?file=' + encodeURIComponent(file), { cache: 'no-store' });
      const j = await r.json();
      if (!j.ok) return toast('copy failed: ' + (j.error || 'not found'));
      await copyText(j.text, 'copied report');
    } catch (e) { toast('copy failed'); }
  }

  function safeHost(host) {
    return String(host || 'unknown').replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 120) || 'unknown';
  }

  function reportFile(f) {
    let host = f.host || '';
    if (!host) { try { host = new URL(f.route).hostname; } catch (e) {} }
    if (!host) return '';
    return safeHost(host) + '/findings/' + f.id + '.md';
  }

  function diskStats() {
    const d = { total: 0, xss: 0, cspt: 0 };
    for (const h of (tree && tree.hosts) || []) {
      for (const f of h.findings || []) {
        if (!f.confirmedFinding) continue;
        d.total++;
        if (/^CSPT/i.test(f.name)) d.cspt++; else d.xss++;
      }
    }
    return d;
  }

  function renderSummary() {
    const box = $('summary');
    const s = state.summary || { total: 0, confirmed: 0, xssConfirmed: 0, xssFlowOnly: 0, cspt: 0 };
    const disk = diskStats();
    if (s.total === 0 && disk.total > 0) {
      box.innerHTML = '<div class="sum-big">' + esc(disk.total) + '</div>' +
        '<div class="sum-label">confirmed findings</div>' +
        '<div class="sum-mini">' +
        '<span class="ok">XSS executed: ' + esc(disk.xss) + '</span>' +
        '<span>CSPT: ' + esc(disk.cspt) + '</span>' +
        '<span>from report files</span>' +
        '</div>';
      return;
    }
    box.innerHTML = '<div class="sum-big">' + esc(s.confirmed) + '</div>' +
      '<div class="sum-label">confirmed findings</div>' +
      '<div class="sum-mini">' +
      '<span class="ok">XSS executed: ' + esc(s.xssConfirmed) + '</span>' +
      '<span>CSPT: ' + esc(s.cspt) + '</span>' +
      '</div>';
  }

  function renderTabCounts(p) {
    const counts = {
      sources: p ? p.sources.length : 0,
      flows: p ? p.flows.length : 0,
      cspt: p ? (p.cspt || []).filter((c) => c.qualified).length : 0,
      listeners: p ? p.listeners.length : 0,
      messages: p ? p.postmsgs.length : 0
    };
    for (const k of Object.keys(counts)) {
      const el = $('n-' + k);
      if (el) el.textContent = counts[k];
    }
  }

  function render() {
    if (!state) return;
    const s = $('status');
    s.textContent = state.browser.connected ? 'connected' : 'disconnected';
    s.className = 'status ' + (state.browser.connected ? 'on' : 'off');
    $('autoScan').checked = !!state.settings.autoScan;
    $('autoCanary').checked = !!state.settings.autoCanary;
    $('reportDir').textContent = state.reportDir;
    $('pageCount').textContent = state.pages.length;
    $('findingCount').textContent = '(' + state.findings.filter(isConfirmed).length + ')';

    renderPages();
    renderSummary();
    renderHead();
    renderTabCounts(selectedPage());
    renderTab();
    renderFindings();
    renderBlocklist();
    renderBlockedParams();
    if (viewMode === 'results') renderResults();
    if (viewMode === 'database' && Date.now() - lastDbFetch > 2500) loadDb(false);

    if (!repEditing && !repLoading && Date.now() - lastTreeAt > 10000) loadTree(true);
  }

  function renderPages() {
    const box = $('pageList');
    if (!state.pages.length) { box.innerHTML = '<div class="empty">no tabs</div>'; return; }
    box.innerHTML = state.pages.map((p) => {
      let host = '';
      try { host = new URL(p.url).host; } catch (e) { host = p.url; }
      const scan = p.scan ? ('pass ' + p.scan.pass + (p.scan.settled ? ' · done' : ' · scanning')) : 'idle';
      const badges = [p.counts.sources + ' src'];
      if (p.scan) badges.push((p.scan.settled ? 'tested ' : 'testing ') + Number(p.scan.testedParams || 0) + ' params');
      badges.push(p.counts.flows + ' flows', p.counts.cspt + ' cspt');
      return '<div class="page-item' + (p.id === (selectedPage() || {}).id ? ' sel' : '') + '" data-id="' + esc(p.id) + '">' +
        '<div class="u">' + esc(host) + '</div>' +
        '<div class="meta"><span>' + esc(scan) + '</span>' + badges.map((b) => '<span>' + esc(b) + '</span>').join('') +
        (p.blocked ? '<span class="badge">blocked</span>' : '') + '</div></div>';
    }).join('');
    box.querySelectorAll('.page-item').forEach((el) => {
      el.addEventListener('click', () => { selectedId = el.dataset.id; render(); });
    });
  }

  function renderHead() {
    const p = selectedPage();
    const head = $('pageHead');
    if (!p) {
      head.innerHTML = '<div class="page-title">No tab attached yet</div>' +
        '<div class="page-url">Browse in DOM Hunter Brave and routes attach automatically.</div>';
      return;
    }
    let host = '';
    try { host = new URL(p.url).host; } catch (e) { host = p.url; }
    const title = p.title ? p.title + ' · ' + host : host;
    const tested = p.scan ? Number(p.scan.testedParams || 0) : 0;
    const liveParams = p.scan ? Number(p.scan.runtimeParams || 0) : 0;
    const chips = [
      p.counts.sources + ' sources',
      p.counts.flows + ' flows',
      p.counts.cspt + ' cspt',
      p.counts.listeners + ' listeners',
      p.scan ? 'tested ' + tested + ' runtime live active params' : 'idle',
      p.scan ? 'pass ' + p.scan.pass + (p.scan.settled ? ' · settled' : ' · scanning') : ''
    ].filter(Boolean);
    const chipHtml = chips.map((c) => {
      const isTested = c.indexOf('runtime live active') !== -1;
      return '<span class="chip"' + (isTested ? ' title="runtime live active params: ' + liveParams + '"' : '') + '>' + esc(c) + '</span>';
    }).join('');
    head.innerHTML =
      '<div class="page-title" title="' + esc(p.url) + '">' + esc(title) + '</div>' +
      '<div class="url">' + esc(p.url) + '</div>' +
      '<div class="chips">' + chipHtml +
      (p.blocked ? '<span class="chip hot">origin blocked</span>' : '') + '</div>';
  }

  function blockedForOrigin(origin) {
    const out = new Set();
    const o = String(origin || '').toLowerCase();
    let host = '';
    try { host = new URL(origin).hostname.toLowerCase(); } catch (e) {}
    for (const key of Object.keys(state.blockedParams || {})) {
      const k = String(key || '').toLowerCase();
      let match = false;
      if (o && k === o) match = true;
      else if (host && k === host) match = true;
      else if (k.indexOf('*') !== -1) {
        const hp = k.replace(/^https?:\/\//, '').replace(/^\.?\*\.?/, '').replace(/[:\/].*$/, '');
        if (hp && host && (host === hp || (host.length > hp.length && host.slice(-(hp.length + 1)) === '.' + hp))) match = true;
      } else if (k.indexOf('http://') === 0 || k.indexOf('https://') === 0) {
        try { if (new URL(k).origin.toLowerCase() === o) match = true; } catch (e) {}
      } else if (host && (host === k || (host.length > k.length && host.slice(-(k.length + 1)) === '.' + k))) match = true;
      if (!match) continue;
      for (const p of (state.blockedParams[key] || [])) out.add(String(p));
    }
    return out;
  }

  function urlParamKeys(url) {
    const out = [];
    try {
      const u = new URL(url);
      u.searchParams.forEach((v, k) => { if (k) out.push({ key: k, kind: 'query', value: v }); });
      const h = (u.hash || '').replace(/^#/, '');
      if (h) {
        const qi = h.indexOf('?');
        const body = qi !== -1 ? h.slice(qi + 1) : (h.indexOf('=') !== -1 ? h : '');
        if (body) {
          for (const pair of body.split('&')) {
            if (!pair) continue;
            const i = pair.indexOf('=');
            const rk = i < 0 ? pair : pair.slice(0, i);
            if (!rk) continue;
            let k = rk;
            try { k = decodeURIComponent(rk.replace(/\+/g, ' ')); } catch (e) {}
            out.push({ key: k, kind: 'hash', value: i < 0 ? '' : pair.slice(i + 1) });
          }
        }
      }
    } catch (e) {}
    return out;
  }

  function sourceParamsFor(p, origin) {
    const map = new Map();
    const ensure = (key, kind, value) => {
      const k = String(key || '');
      if (!k) return null;
      let row = map.get(k);
      if (!row) { row = { key: k, kinds: [], value: '', hidden: false, count: 0, blocked: false }; map.set(k, row); }
      if (kind && row.kinds.indexOf(kind) === -1) row.kinds.push(kind);
      if (value && String(value).length > row.value.length) row.value = String(value);
      return row;
    };
    for (const s of p.sources || []) {
      const row = ensure(s.key, s.kind, s.value);
      if (!row) continue;
      if (s.hidden) row.hidden = true;
      row.count += Number(s.count || 0);
    }
    for (const u of [p.url, p.scan && p.scan.baseUrl]) {
      if (!u) continue;
      for (const x of urlParamKeys(u)) ensure(x.key, x.kind, x.value);
    }
    const blockedSet = blockedForOrigin(origin);
    for (const k of blockedSet) ensure(k, '', '');
    for (const row of map.values()) {
      if (blockedSet.has(row.key)) row.blocked = true;
      row.blockable = row.key !== '__dh_canary' && (row.blocked || row.kinds.some((k) => k === 'query' || k === 'hash' || k === 'path'));
    }
    return Array.from(map.values());
  }

  function updateSrcBlockBar() {
    const p = selectedPage();
    const origin = p ? pageOriginOf(p) : '';
    const n = srcSelected.size;
    const b = $('srcBlockBtn');
    if (b) { b.disabled = !origin || !n; b.textContent = 'Block selected' + (n ? ' (' + n + ')' : ''); }
    const c = $('srcBlockClearSelBtn');
    if (c) c.disabled = !n;
  }

  function renderTab() {
    const body = $('tabBody');
    const p = selectedPage();
    if (!p) { body.innerHTML = '<div class="empty">nothing yet</div>'; return; }

    if (tab === 'sources') {
      const origin = pageOriginOf(p);
      const scope = p.id + '|' + origin;
      if (scope !== srcSelScope) { srcSelScope = scope; srcSelected.clear(); }
      const rows = sourceParamsFor(p, origin);
      if (!rows.length) { body.innerHTML = '<div class="empty">No sources discovered yet.</div>'; return; }
      const selectable = new Set(rows.filter((r) => r.blockable && !r.blocked).map((r) => r.key));
      for (const k of Array.from(srcSelected)) if (!selectable.has(k)) srcSelected.delete(k);
      const blockedCount = blockedForOrigin(origin).size;
      const anyBlocked = Object.keys(state.blockedParams || {}).some((k) => (state.blockedParams[k] || []).length);
      const n = srcSelected.size;
      const bar =
        '<div class="src-block-bar">' +
          '<button id="srcBlockBtn" type="button" class="danger-ghost"' + (!origin || !n ? ' disabled' : '') + '>Block selected' + (n ? ' (' + n + ')' : '') + '</button>' +
          '<button id="srcBlockClearSelBtn" type="button" class="mini ghost"' + (n ? '' : ' disabled') + '>clear selection</button>' +
          (blockedCount ? '<button id="srcClearOriginBtn" type="button" class="mini danger-ghost" title="delete blocked parameters for this origin">delete origin (' + blockedCount + ')</button>' : '') +
          (anyBlocked ? '<button id="srcClearAllBtn" type="button" class="mini danger-ghost" title="delete all blocked parameters">delete all</button>' : '') +
          '<span class="muted">origin: <code>' + esc(origin || 'unknown') + '</code></span>' +
        '</div>';
      const table =
        '<table><thead><tr><th class="pick-col"></th><th>Parameter</th><th>Kind</th><th>Example</th><th>Hidden</th><th>Seen</th></tr></thead><tbody>' +
        rows.map((r) => {
          let pick = '';
          if (r.blocked) pick = '<input type="checkbox" class="src-pick" checked disabled title="blocked">';
          else if (r.blockable) pick = '<input type="checkbox" class="src-pick" data-key="' + esc(r.key) + '"' + (srcSelected.has(r.key) ? ' checked' : '') + '>';
          const kinds = r.kinds.length ? r.kinds.join(', ') : '—';
          return '<tr>' +
            '<td class="pick-col">' + pick + '</td>' +
            '<td><code>' + esc(r.key) + '</code>' + (r.blocked ? '<span class="tag-blocked">blocked</span>' : '') + '</td>' +
            '<td>' + esc(kinds) + '</td>' +
            '<td><code>' + esc(r.value) + '</code></td>' +
            '<td>' + (r.hidden ? 'yes' : '') + '</td>' +
            '<td>' + (r.count || '') + '</td>' +
            '</tr>';
        }).join('') +
        '</tbody></table>';
      body.innerHTML = '<div class="hint">Direct user-control sources only: query, hash, path, url, postmessage.</div>' + bar + table;
      return;
    }

    if (tab === 'flows') {
      if (!p.flows.length) { body.innerHTML = '<div class="empty">No source reached a sink yet.</div>'; return; }
      body.innerHTML = p.flows.map((f) => {
        const hits = (f.hits || []).map((h) => h.key + ' (' + h.taint + ')').join(', ');
        return '<div class="flow"><div class="h"><span class="sink">' + esc(f.sink) + '</span><span class="muted">' + esc(f.detail || '') + '</span></div>' +
          '<div class="b"><div><b>source:</b> <code>' + esc(hits) + '</code></div>' +
          '<pre>' + esc(f.value) + '</pre><pre>' + esc(f.stack) + '</pre></div></div>';
      }).join('');
      return;
    }

    if (tab === 'cspt') {
      const rows = (p.cspt || []).filter((c) => c.qualified);
      const ignored = (p.cspt || []).length - rows.length;
      const ignoredNote = ignored ? '<div class="hint">' + ignored + ' request path reflection(s) ignored: read-only method, path segment, or non-JSON response.</div>' : '';
      if (!rows.length) { body.innerHTML = '<div class="empty">No qualifying CSPT (query parameter → JSON API path on POST/PUT/PATCH/DELETE).</div>' + ignoredNote; return; }
      body.innerHTML = '<div class="hint">Only query-parameter values placed in a JSON API path with a state-changing method are reported.</div>' +
        '<table><thead><tr><th>Method</th><th>URL</th><th>Source</th><th>Response</th></tr></thead><tbody>' +
        rows.map((c) => '<tr><td><code>' + esc(c.method) + '</code></td><td><code>' + esc(c.url) + '</code></td><td><code>' + esc((c.hits || []).join(', ')) + '</code></td><td><span style="color:var(--ok)">JSON</span></td></tr>').join('') +
        '</tbody></table>' + ignoredNote;
      return;
    }

    if (tab === 'listeners') {
      if (!p.listeners.length) { body.innerHTML = '<div class="empty">No message listeners seen.</div>'; return; }
      body.innerHTML = p.listeners.map((l) =>
        '<div class="flow"><div class="h"><span class="sink">' + esc(l.target) + '</span><span class="muted">' + (l.originCheck ? 'origin check visible' : 'no origin check visible') + '</span></div>' +
        '<div class="b"><pre>' + esc(l.handler) + '</pre></div></div>').join('');
      return;
    }

    if (tab === 'messages') {
      if (!p.postmsgs.length) { body.innerHTML = '<div class="empty">No inbound messages yet.</div>'; return; }
      body.innerHTML = '<table><thead><tr><th>Origin</th><th>Length</th><th>Preview</th></tr></thead><tbody>' +
        p.postmsgs.map((m) => '<tr><td><code>' + esc(m.origin) + '</code></td><td>' + esc(m.len) + '</td><td><code>' + esc(m.preview) + '</code></td></tr>').join('') +
        '</tbody></table>';
    }
  }

  function renderFindings() {
    const box = $('findings');
    const rows = state.findings.filter(isConfirmed);
    if (!rows.length) { box.innerHTML = '<div class="empty">no confirmed findings yet</div>'; return; }
    box.innerHTML = rows.map((f) => {
      const conf = isConfirmed(f);
      const file = reportFile(f);
      return '<div class="finding ' + esc(f.severity) + (conf ? ' confirmed' : '') + '">' +
        '<div><span class="id">' + esc(f.id) + '</span> <span class="t">' + esc(f.type) + '</span>' +
        (conf ? ' <span class="tag-ok">CONFIRMED</span>' : '') + '</div>' +
        '<div class="d"><b>' + esc(f.source) + '</b> → <code>' + esc(f.sink) + '</code></div>' +
        (f.execution ? '<div class="d"><b>execution:</b> ' + esc(f.execution.status) + (f.execution.reason ? ' — ' + esc(f.execution.reason) : '') + '</div>' : '') +
        '<div class="d">' + esc(f.confidence) + ' confidence · ' + esc(f.status) + '</div>' +
        (file ? '<div class="d"><a href="#" data-report="' + esc(file) + '">open report</a></div>' : '') +
        '</div>';
    }).join('');
  }

  function renderBlocklist() {
    const box = $('blockList');
    if (!state.blocklist.length) { box.innerHTML = '<div class="muted">none</div>'; return; }
    box.innerHTML = state.blocklist.map((o) =>
      '<div class="block-item"><code>' + esc(o) + '</code><span class="x" data-origin="' + esc(o) + '">remove</span></div>').join('');
    box.querySelectorAll('.x').forEach((el) => el.addEventListener('click', async () => {
      await api('/api/blocklist', { action: 'remove', origin: el.dataset.origin });
      toast('unblocked ' + el.dataset.origin);
    }));
  }

  function pageOriginOf(p) {
    try {
      const o = new URL(p.url).origin;
      return o && o !== 'null' ? o : '';
    } catch (e) { return ''; }
  }

  function renderBlockedParams() {
    const box = $('blockedParamList');
    if (!box) return;
    const bp = state.blockedParams || {};
    const sel = $('blockedParamOrigin');
    const origins = [];
    const addOrigin = (o) => { if (o && !origins.includes(o)) origins.push(o); };
    const sp = selectedPage();
    const selectedOrigin = sp ? pageOriginOf(sp) : '';
    if (selectedOrigin) addOrigin(selectedOrigin);
    for (const p of state.pages || []) addOrigin(pageOriginOf(p));
    for (const o of Object.keys(bp)) addOrigin(o);
    if (sel) {
      const prev = sel.value;
      const opts = origins.length ? origins : [''];
      sel.innerHTML = opts.map((o) => '<option value="' + esc(o) + '">' + esc(o || '(no origin)') + '</option>').join('');
      sel.value = (prev && opts.includes(prev)) ? prev : (selectedOrigin || opts[0] || '');
    }
    const groupList = Object.keys(bp).filter((o) => Array.isArray(bp[o]) && bp[o].length);
    let total = 0;
    for (const o of groupList) total += bp[o].length;
    const count = $('blockedParamCount');
    if (count) count.textContent = total ? '(' + total + ')' : '';
    const clearAll = $('blockedParamClearAll');
    if (clearAll) clearAll.disabled = !total;
    if (!total) { box.innerHTML = '<div class="muted">none</div>'; return; }
    box.innerHTML = groupList.map((origin) => {
      const params = bp[origin] || [];
      return '<div class="block-group">' +
        '<div class="block-group-h"><code>' + esc(origin) + '</code>' +
        '<span class="x" data-clear-origin="' + esc(origin) + '" title="delete all blocked parameters for this origin">delete origin</span></div>' +
        params.map((param) =>
          '<div class="block-item"><code>' + esc(param) + '</code>' +
          '<span class="x" data-origin="' + esc(origin) + '" data-param="' + esc(param) + '">remove</span></div>').join('') +
        '</div>';
    }).join('');
    box.querySelectorAll('.x[data-param]').forEach((el) => el.addEventListener('click', async () => {
      await api('/api/blocked-params', { action: 'remove', origin: el.dataset.origin, param: el.dataset.param });
      toast('unblocked param ' + el.dataset.param);
    }));
    box.querySelectorAll('.x[data-clear-origin]').forEach((el) => el.addEventListener('click', async () => {
      const origin = el.dataset.clearOrigin;
      const r = await api('/api/blocked-params', { action: 'clear-origin', origin });
      if (!r || !r.ok) return toast('delete failed');
      toast('deleted blocked params for ' + origin);
    }));
  }

  $('autoScan').addEventListener('change', async (e) => {
    await api('/api/settings', { autoScan: e.target.checked });
    toast('auto-scan ' + (e.target.checked ? 'on' : 'off'));
  });
  $('autoCanary').addEventListener('change', async (e) => {
    await api('/api/settings', { autoCanary: e.target.checked });
    toast('canary pass ' + (e.target.checked ? 'on' : 'off'));
  });

  $('rescan').addEventListener('click', async () => {
    const p = selectedPage();
    if (!p) return toast('no tab');
    await api('/api/rescan', { pageId: p.id });
    toast('rescan started');
  });

  $('canary').addEventListener('click', async () => {
    const p = selectedPage();
    if (!p) return toast('no tab');
    const r = await api('/api/canary', { pageId: p.id });
    toast(r.ok ? 'canary pass: ' + r.count + ' params' : (r.error || 'failed'));
  });

  $('blockOrigin').addEventListener('click', async () => {
    const p = selectedPage();
    if (!p) return toast('no tab');
    let origin = '';
    try { origin = new URL(p.url).origin; } catch (e) { return toast('invalid URL'); }
    if (origin === 'null') return toast('no origin');
    await api('/api/blocklist', { action: 'add', origin });
    toast('blocked ' + origin);
  });

  $('openReports').addEventListener('click', async () => {
    const r = await api('/api/open-reports');
    toast('opening ' + r.dir);
  });

  $('blockForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const v = $('blockInput').value.trim();
    if (!v) return;
    await api('/api/blocklist', { action: 'add', origin: v });
    $('blockInput').value = '';
    toast('blocked ' + v);
  });

  $('blockedParamForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const origin = ($('blockedParamOrigin').value || '').trim();
    const param = $('blockedParamInput').value.trim();
    if (!origin) return toast('no origin');
    if (!param) return toast('enter a parameter name');
    const r = await api('/api/blocked-params', { action: 'add', origin, param });
    if (!r || !r.ok) return toast('block failed: ' + ((r && r.error) || 'unknown'));
    $('blockedParamInput').value = '';
    toast('blocked param ' + param + ' on ' + origin);
  });

  $('blockedParamClearAll').addEventListener('click', async () => {
    const r = await api('/api/blocked-params', { action: 'clear-all' });
    if (!r || !r.ok) return toast('delete failed');
    srcSelected.clear();
    toast('deleted all blocked parameters');
  });

  $('tabBody').addEventListener('change', (e) => {
    const cb = e.target.closest('.src-pick');
    if (!cb || cb.disabled) return;
    const k = cb.dataset.key;
    if (!k) return;
    if (cb.checked) srcSelected.add(k); else srcSelected.delete(k);
    updateSrcBlockBar();
  });

  $('tabBody').addEventListener('click', async (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.id === 'srcBlockClearSelBtn') {
      srcSelected.clear();
      renderTab();
      return;
    }
    if (b.id === 'srcBlockBtn') {
      const p = selectedPage();
      if (!p) return toast('no tab');
      const origin = pageOriginOf(p);
      if (!origin) return toast('no origin');
      const keys = Array.from(srcSelected);
      if (!keys.length) return toast('select parameters first');
      const r = await api('/api/blocked-params', { action: 'add', origin, params: keys });
      if (!r || !r.ok) return toast('block failed: ' + ((r && r.error) || 'unknown'));
      srcSelected.clear();
      toast('blocked ' + keys.length + ' param(s) on ' + origin);
      return;
    }
    if (b.id === 'srcClearOriginBtn') {
      const p = selectedPage();
      if (!p) return toast('no tab');
      const origin = pageOriginOf(p);
      if (!origin) return toast('no origin');
      const r = await api('/api/blocked-params', { action: 'clear-origin', origin });
      if (!r || !r.ok) return toast('delete failed');
      srcSelected.clear();
      toast('deleted blocked params for ' + origin);
      return;
    }
    if (b.id === 'srcClearAllBtn') {
      const r = await api('/api/blocked-params', { action: 'clear-all' });
      if (!r || !r.ok) return toast('delete failed');
      srcSelected.clear();
      toast('deleted all blocked parameters');
    }
  });

  $('tabs').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-tab]');
    if (!b) return;
    tab = b.dataset.tab;
    document.querySelectorAll('#tabs button').forEach((x) => x.classList.toggle('active', x === b));
    renderTab();
  });

  $('findings').addEventListener('click', (e) => {
    const a = e.target.closest('a[data-report]');
    if (!a) return;
    e.preventDefault();
    openReport(a.dataset.report);
  });

  $('repRefresh').addEventListener('click', () => loadTree(true));

  $('sideReports').addEventListener('click', (e) => {
    const f = e.target.closest('[data-file]');
    if (!f) return;
    openReport(f.dataset.file);
  });

  $('repTools').addEventListener('click', onReportTool);
  $('repBack').addEventListener('click', closeReport);

  $('viewswitch').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-view]');
    if (!b) return;
    if (document.body.classList.contains('report-mode') && !closeReport()) return;
    setViewMode(b.dataset.view);
  });

  $('resultsTabs').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-rsub]');
    if (!b) return;
    setRSub(b.dataset.rsub);
  });

  $('rq').addEventListener('input', (e) => {
    rq = (e.target.value || '').trim().toLowerCase();
    resultsSig = '';
    renderResults();
  });

  $('resultsView').addEventListener('click', async (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.openReport) { await openReport(b.dataset.openReport); return; }
    if (b.dataset.editReport) { await openReport(b.dataset.editReport, true); return; }
    if (b.dataset.copyReport) { await copyReport(b.dataset.copyReport); return; }
    if (b.dataset.copyFinding) {
      const f = findingByKey(b.dataset.copyFinding);
      if (f) await copyText(findingText(f), 'copied finding');
      return;
    }
    if (b.dataset.copyRoute) { await copyText(routeText(b.dataset.copyRoute), 'copied route flows'); return; }
    if (b.dataset.copyOrigin) { await copyText(originText(b.dataset.copyOrigin), 'copied origin flows'); return; }
  });

  $('dbList').addEventListener('click', (e) => {
    const b = e.target.closest('[data-dbact]');
    if (!b) return;
    dbAct(b);
  });

  $('dbRefresh').addEventListener('click', () => { db.sig = ''; loadDb(true); });

  $('dbExport').addEventListener('click', () => { window.location.href = '/api/db/export'; });

  $('dbHost').addEventListener('change', (e) => {
    db.host = e.target.value || '';
    db.sig = '';
    loadDb(true);
  });

  $('dbType').addEventListener('change', (e) => {
    db.type = e.target.value || '';
    db.sig = '';
    loadDb(true);
  });

  $('dbQ').addEventListener('input', (e) => {
    db.q = (e.target.value || '').trim();
    clearTimeout(db.timer);
    db.timer = setTimeout(() => { db.sig = ''; loadDb(true); }, 220);
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && document.body.classList.contains('report-mode')) closeReport();
  });

  loadTree(false);
  connect();
})();
