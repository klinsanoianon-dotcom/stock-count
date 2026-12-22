/* Variance & Approval (desktop) — v1.1.0
 * For APPROVER / ADMIN: compare counted qty with the SOH snapshot, approve or reject
 * adjustments with a root cause, and export approved lines as an EBS adjustment CSV.
 * Every rule (roles, value limit, segregation of duties, stale check) is enforced by the API.
 */
(function () {
  'use strict';
  var CFG = window.APP_CONFIG || {};
  var VERSION = '1.1.0';

  var S = { auth: null, sessions: [], sessionId: '', rep: null, loading: false, error: '',
            f: { view: 'decide', subinv: '', q: '' }, sort: { key: 'absValue', dir: -1 }, sel: {}, limit: 300,
            dialog: null, lastExport: null };

  /* ───────── storage (per tab, never required) ───────── */
  function store(k, v) { try { if (v === undefined) return JSON.parse(sessionStorage.getItem(k) || 'null'); sessionStorage.setItem(k, JSON.stringify(v)); } catch (e) { return null; } }
  function unstore(k) { try { sessionStorage.removeItem(k); } catch (e) { /* ignore */ } }

  /* ───────── format ───────── */
  function fmt(n, d) {
    if (n == null || n === '') return '—';
    var x = Number(n);
    try { return x.toLocaleString('en-US', { minimumFractionDigits: d || 0, maximumFractionDigits: d == null ? 3 : d }); }
    catch (e) { return String(Math.round(x * 100) / 100); }
  }
  function signed(n, d) { return n == null ? '—' : (n > 0 ? '+' : n < 0 ? '−' : '') + fmt(Math.abs(n), d); }
  function fmtTime(iso) {
    var d = new Date(iso); if (isNaN(d)) return '—';
    try { return d.toLocaleString('th-TH', { day: '2-digit', month: 'short', year: '2-digit', hour: '2-digit', minute: '2-digit' }); }
    catch (e) { return d.toISOString().slice(0, 16).replace('T', ' '); }
  }

  /* ───────── API ───────── */
  function api(action, payload) {
    if (!CFG.API_URL || /PASTE_/.test(CFG.API_URL)) return Promise.reject(new Error('ยังไม่ได้ตั้งค่า API_URL ใน config.js'));
    return fetch(CFG.API_URL, { method: 'POST', redirect: 'follow', headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ action: action, token: S.auth ? S.auth.token : '', payload: payload || {} }) })
      .then(function (res) { return res.text(); }, function () { throw new Error('เชื่อมต่อ Server ไม่ได้ — ตรวจสัญญาณแล้วลองใหม่'); })
      .then(function (txt) {
        var j; try { j = JSON.parse(txt); } catch (e) { throw new Error('API ตอบกลับไม่ใช่ JSON — ตรวจการ Deploy ให้เป็น Anyone และใช้ลิงก์ /exec'); }
        if (!j.ok) {
          if (j.code === 'AUTH') { S.auth = null; unstore('apv_auth'); render(); }
          var e = new Error(j.message || 'เกิดข้อผิดพลาด'); e.code = j.code; throw e;
        }
        return j.data;
      });
  }

  /* ───────── DOM ───────── */
  function h(tag, props) {
    var el = document.createElement(tag); props = props || {};
    Object.keys(props).forEach(function (k) {
      var v = props[k]; if (v == null || v === false) return;
      if (k === 'class') el.className = v; else if (k === 'text') el.textContent = v;
      else if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === 'value') el.value = v; else if (k === 'checked') el.checked = !!v;
      else el.setAttribute(k, v === true ? '' : v);
    });
    for (var i = 2; i < arguments.length; i++) add(el, arguments[i]);
    return el;
  }
  function add(el, k) { if (k == null || k === false) return; if (Array.isArray(k)) return k.forEach(function (x) { add(el, x); }); el.appendChild(typeof k === 'object' ? k : document.createTextNode(String(k))); }
  function badge(t, kind) { return h('span', { class: 'badge b-' + kind, text: t }); }
  var toastT;
  function toast(title, msg, err) {
    var t = document.getElementById('toast'); t.className = err ? 'err' : 'ok';
    t.replaceChildren(h('b', { text: title }), msg ? h('div', { class: 'meta', text: msg }) : null); t.hidden = false;
    clearTimeout(toastT); toastT = setTimeout(function () { t.hidden = true; }, err ? 7000 : 3500);
  }

  var STATUS = {
    NOT_COUNTED: ['ยังไม่นับ', 'mute'], UNCHECKED: ['รอ Checker', 'warn'], RECOUNT: ['รอ Recount', 'risk'],
    MATCH: ['ตรงกัน', 'ok'], VARIANCE: ['มีส่วนต่าง', 'info']
  };
  var APPROVAL = { APPROVED: ['อนุมัติแล้ว', 'ok'], REJECTED: ['ไม่อนุมัติ', 'risk'], EXPORTED: ['ส่งออกแล้ว', 'info'], STALE: ['ยอดเปลี่ยน ต้องอนุมัติใหม่', 'warn'] };
  var VIEWS = [
    ['decide', 'ต้องตัดสินใจ'], ['over', 'เกินเกณฑ์'], ['blocked', 'ยังไม่พร้อมอนุมัติ'], ['approved', 'อนุมัติแล้ว รอส่งออก'],
    ['exported', 'ส่งออกแล้ว'], ['rejected', 'ไม่อนุมัติ'], ['match', 'ตรงกัน'], ['all', 'ทั้งหมด']
  ];
  function selectable(r) { return r.status === 'VARIANCE' && r.approval !== 'EXPORTED'; }
  function inView(r) {
    switch (S.f.view) {
      case 'decide': return r.status === 'VARIANCE' && (r.approval === '' || r.approval === 'STALE');
      case 'over': return r.overTol && r.status !== 'NOT_COUNTED';
      case 'blocked': return ['NOT_COUNTED', 'UNCHECKED', 'RECOUNT'].indexOf(r.status) >= 0;
      case 'approved': return r.approval === 'APPROVED';
      case 'exported': return r.approval === 'EXPORTED';
      case 'rejected': return r.approval === 'REJECTED';
      case 'match': return r.status === 'MATCH';
      default: return true;
    }
  }
  function visibleRows() {
    if (!S.rep) return [];
    var q = S.f.q.trim().toUpperCase();
    var rows = S.rep.rows.filter(function (r) {
      return inView(r) && (!S.f.subinv || r.subinv === S.f.subinv) &&
        (!q || (r.item + ' ' + r.locator).toUpperCase().indexOf(q) >= 0);
    });
    var k = S.sort.key, dir = S.sort.dir;
    var val = function (r) { return k === 'absValue' ? Math.abs(r.value || 0) : k === 'absPct' ? Math.abs(r.pct || 0) : r[k]; };
    return rows.sort(function (a, b) {
      var x = val(a), y = val(b);
      if (x == null) return 1; if (y == null) return -1;
      return (typeof x === 'number' ? x - y : String(x).localeCompare(String(y))) * dir;
    });
  }

  /* ───────── views ───────── */
  function render() {
    var app = document.getElementById('app');
    try { app.replaceChildren(S.auth ? viewMain() : viewLogin()); }
    catch (e) { console.error(e); app.replaceChildren(h('div', { class: 'body' }, h('div', { class: 'notice risk' }, h('b', { text: 'แสดงหน้าจอไม่ได้' }), h('div', { class: 'meta', text: String(e.message || e) })))); }
    if (S.dialog) document.body.appendChild(S.dialog);
  }

  function viewLogin() {
    var err = h('div', { class: 'err', role: 'alert' });
    var uid = h('input', { class: 'input mono', id: 'uid', autocomplete: 'username', autocapitalize: 'characters' });
    var pin = h('input', { class: 'input mono', id: 'pin', type: 'password', inputmode: 'numeric', autocomplete: 'current-password', maxlength: '8' });
    var btn = h('button', { class: 'btn primary', type: 'submit', text: 'เข้าสู่ระบบ' });
    setTimeout(function () { uid.focus(); }, 30);
    return h('div', null,
      h('header', { class: 'top' }, h('div', { class: 't' }, h('h1', { text: 'Variance & Approval' }), h('div', { class: 'meta', text: 'Stock Count · v' + VERSION }))),
      h('form', { class: 'body login', onSubmit: function (e) {
        e.preventDefault(); err.textContent = ''; btn.disabled = true; btn.textContent = 'กำลังตรวจสอบ…';
        api('login', { userId: uid.value, pin: pin.value }).then(function (d) {
          if (['APPROVER', 'ADMIN'].indexOf(d.user.role) < 0) throw new Error('หน้านี้สำหรับบทบาท APPROVER หรือ ADMIN เท่านั้น');
          S.auth = d; store('apv_auth', d); return loadSessions();
        }).catch(function (e2) { S.auth = null; err.textContent = e2.message; btn.disabled = false; btn.textContent = 'เข้าสู่ระบบ'; });
      } },
        h('div', { class: 'stack' }, h('label', { class: 'lbl', for: 'uid', text: 'รหัสผู้ใช้' }), uid),
        h('div', { class: 'stack' }, h('label', { class: 'lbl', for: 'pin', text: 'PIN' }), pin), err, btn));
  }

  function loadSessions() {
    return api('bootstrap').then(function (m) {
      S.sessions = m.sessions || [];
      var saved = store('apv_session');
      S.sessionId = S.sessions.some(function (s) { return s.id === saved; }) ? saved : (S.sessions[0] ? S.sessions[0].id : '');
      render(); return loadReport();
    });
  }

  function loadReport() {
    if (!S.sessionId) { render(); return Promise.resolve(); }
    S.loading = true; S.error = ''; render();
    return api('varianceReport', { sessionId: S.sessionId }).then(function (rep) {
      S.rep = rep; S.rep.loadedAt = new Date().toISOString();
      var keep = {}; rep.rows.forEach(function (r) { if (S.sel[r.key] && selectable(r)) keep[r.key] = 1; }); S.sel = keep;
    }).catch(function (e) { S.error = e.message; }).then(function () { S.loading = false; render(); });
  }

  function viewMain() {
    var u = S.auth.user, rep = S.rep, sm = rep && rep.summary;
    var rows = visibleRows();
    var selKeys = Object.keys(S.sel);
    var selRows = rep ? rep.rows.filter(function (r) { return S.sel[r.key]; }) : [];
    var selValue = selRows.reduce(function (a, r) { return a + (r.value || 0); }, 0);
    var subinvs = []; (rep ? rep.rows : []).forEach(function (r) { if (subinvs.indexOf(r.subinv) < 0) subinvs.push(r.subinv); });
    var opt = function (v, t, cur) { var o = h('option', { value: v, text: t }); if (v === cur) o.selected = true; return o; };

    var head = h('header', { class: 'top' },
      h('div', { class: 't' }, h('div', { class: 'meta', text: 'Stock Count / Approval' }), h('h1', { text: 'Variance & Approval' })),
      h('span', { class: 'meta', text: rep ? 'ข้อมูล ณ ' + fmtTime(rep.loadedAt) : '' }),
      h('button', { class: 'btn', text: S.loading ? 'กำลังโหลด…' : 'รีเฟรช', disabled: S.loading, onClick: loadReport }),
      h('span', { class: 'meta' }, h('span', { class: 'm', text: u.id }), ' · ' + u.role),
      h('button', { class: 'btn ghost', text: 'ออกจากระบบ', onClick: function () { S.auth = null; S.rep = null; unstore('apv_auth'); render(); } }));

    var filter = h('div', { class: 'filter' },
      h('div', { class: 'field' }, h('label', { class: 'lbl', for: 'fs', text: 'รอบนับ' }),
        h('select', { class: 'input mono', id: 'fs', onChange: function (e) { S.sessionId = e.target.value; store('apv_session', S.sessionId); S.sel = {}; S.rep = null; loadReport(); } },
          S.sessions.length ? S.sessions.map(function (s) { return opt(s.id, s.name, S.sessionId); }) : opt('', 'ไม่มีรอบนับที่เปิด', ''))),
      h('div', { class: 'field' }, h('label', { class: 'lbl', for: 'fv', text: 'มุมมอง' }),
        h('select', { class: 'input', id: 'fv', onChange: function (e) { S.f.view = e.target.value; S.limit = 300; render(); } },
          VIEWS.map(function (v) { return opt(v[0], v[1], S.f.view); }))),
      h('div', { class: 'field' }, h('label', { class: 'lbl', for: 'fb', text: 'Subinventory' }),
        h('select', { class: 'input mono', id: 'fb', onChange: function (e) { S.f.subinv = e.target.value; render(); } },
          opt('', 'ทั้งหมด', S.f.subinv), subinvs.map(function (s) { return opt(s, s, S.f.subinv); }))),
      h('div', { class: 'field wide' }, h('label', { class: 'lbl', for: 'fq', text: 'ค้นหา Item / Locator' }),
        h('input', { class: 'input mono', id: 'fq', value: S.f.q, placeholder: 'เช่น PN-0001 หรือ A-03', onInput: function (e) {
          S.f.q = e.target.value; var pos = e.target.selectionStart; render(); var el = document.getElementById('fq'); el.focus(); el.setSelectionRange(pos, pos);
        } })));

    var strip = sm ? h('div', { class: 'strip' },
      cell('Locator ปิดนับแล้ว', fmt(rep.locators.done) + ' / ' + fmt(rep.locators.total), 'จาก Locator ที่ Active'),
      cell('รายการนับแล้ว', fmt(sm.counted) + ' / ' + fmt(sm.lines), sm.notCounted ? fmt(sm.notCounted) + ' ยังไม่นับ' : 'ครบทุกรายการ'),
      cell('Accuracy (±' + rep.config.tolPct + '%)', sm.accuracyPct == null ? '—' : fmt(sm.accuracyPct, 1) + '%', fmt(sm.withinTol) + ' รายการอยู่ในเกณฑ์', sm.accuracyPct != null && sm.accuracyPct < 95 ? 'warn' : ''),
      cell('มูลค่าส่วนต่างสุทธิ', signed(sm.netValue, 2), 'บาท · ค่าสัมบูรณ์ ' + fmt(sm.absValue, 2), sm.netValue < 0 ? 'risk' : ''),
      cell('รออนุมัติ', fmt(sm.pending), fmt(sm.blocked) + ' รายการยังไม่พร้อม', sm.pending ? 'warn' : ''),
      cell('อนุมัติแล้ว รอส่งออก', fmt(sm.approved), fmt(sm.exported) + ' รายการส่งออกแล้ว', sm.approved ? 'ok' : '')) : null;

    var body = h('div', { class: 'body' }, filter,
      S.error ? h('div', { class: 'notice risk', role: 'alert' }, h('b', { text: 'โหลดข้อมูลไม่สำเร็จ' }), h('div', { class: 'meta', text: S.error })) : null,
      rep && !rep.snapshotAt ? h('div', { class: 'notice warn' }, h('b', { text: 'ยังไม่มี SOH Snapshot ของรอบนี้' }),
        h('div', { class: 'meta', text: 'วางยอด SOH จาก Oracle EBS ณ เวลา Cut-off ลงชีต SOH_Snapshot ก่อน ไม่เช่นนั้นทุกรายการจะถือว่า SOH = 0' })) : null,
      rep && rep.snapshotAt ? h('div', { class: 'meta', text: 'SOH Snapshot ณ ' + fmtTime(rep.snapshotAt) + ' · อนุมัติได้ครั้งละไม่เกิน 500 รายการ · ' +
        (rep.config.requireCheck ? 'ต้องผ่าน Checker ทุก Tag ก่อนอนุมัติ' : 'อนุมัติได้โดยไม่ต้องผ่าน Checker') + ' · APPROVER อนุมัติได้ไม่เกิน ' + fmt(rep.config.approveLimit) + ' บาทต่อรายการ' }) : null,
      strip,
      !rep ? h('div', { class: 'panel', text: S.loading ? 'กำลังโหลดข้อมูล…' : S.sessionId ? 'ยังไม่มีข้อมูล' : 'ไม่มีรอบนับที่เปิดอยู่' }) : table(rows, selKeys, selValue),
      rep ? h('div', { class: 'two' }, exportPanel(), historyPanel()) : null);
    return h('div', null, head, body);
  }

  function cell(k, v, c, tone) {
    return h('div', null, h('div', { class: 'lbl', text: k }), h('div', { class: 'v' + (tone ? ' ' + tone : ''), style: tone ? 'color:var(--' + tone + ')' : null, text: v }), h('div', { class: 'c', text: c }));
  }

  function table(rows, selKeys, selValue) {
    var shown = rows.slice(0, S.limit);
    var selectableShown = shown.filter(selectable);
    var allOn = selectableShown.length && selectableShown.every(function (r) { return S.sel[r.key]; });
    var th = function (label, key, num) {
      var arrow = S.sort.key === key ? (S.sort.dir > 0 ? ' ▲' : ' ▼') : '';
      return h('th', { class: num ? 'num' : null, 'aria-sort': S.sort.key === key ? (S.sort.dir > 0 ? 'ascending' : 'descending') : null },
        h('button', { type: 'button', text: label + arrow, onClick: function () {
          if (S.sort.key === key) S.sort.dir *= -1; else { S.sort.key = key; S.sort.dir = num ? -1 : 1; } render();
        } }));
    };
    return h('div', { class: 'tablewrap' },
      h('div', { class: 'tools' },
        h('span', { class: 'meta', text: 'แสดง ' + fmt(shown.length) + ' จาก ' + fmt(rows.length) + ' รายการ' + (selKeys.length ? ' · เลือก ' + selKeys.length + ' รายการ มูลค่า ' + signed(selValue, 2) + ' บาท' : '') }),
        h('button', { class: 'btn', text: 'Export มุมมองนี้ (CSV)', disabled: !rows.length, onClick: function () { downloadVariance(rows); } }),
        h('button', { class: 'btn danger', text: 'ไม่อนุมัติ', disabled: !selKeys.length, onClick: function () { openDecision('REJECTED', selKeys); } }),
        h('button', { class: 'btn primary', text: 'อนุมัติ ' + (selKeys.length || ''), disabled: !selKeys.length, onClick: function () { openDecision('APPROVED', selKeys); } })),
      h('table', { class: 'grid' },
        h('thead', null, h('tr', null,
          h('th', null, h('input', { type: 'checkbox', 'aria-label': 'เลือกทุกรายการที่อนุมัติได้', checked: allOn, disabled: !selectableShown.length, onChange: function (e) {
            selectableShown.forEach(function (r) { if (e.target.checked) S.sel[r.key] = 1; else delete S.sel[r.key]; }); render();
          } })),
          th('SUBINV', 'subinv'), th('LOCATOR', 'locator'), th('ITEM', 'item'), h('th', { text: 'UOM' }),
          th('SOH', 'soh', true), th('นับได้', 'count', true), th('ส่วนต่าง', 'diff', true), th('%', 'absPct', true), th('มูลค่า (บาท)', 'absValue', true),
          th('TAG', 'tags', true), h('th', { text: 'สถานะนับ' }), h('th', { text: 'การอนุมัติ' }))),
        h('tbody', null, shown.length ? shown.map(rowEl) : h('tr', null, h('td', { colspan: '13', class: 'empty', style: 'text-align:center;height:72px', text: 'ไม่มีรายการในมุมมองนี้' })))),
      rows.length > S.limit ? h('div', { class: 'tools' }, h('button', { class: 'btn', text: 'แสดงเพิ่มอีก 300 รายการ', onClick: function () { S.limit += 300; render(); } })) : null);
  }

  function rowEl(r) {
    var st = STATUS[r.status] || [r.status, 'mute'], ap = APPROVAL[r.approval];
    var cls = function (n) { return 'num' + (n < 0 ? ' neg' : n > 0 ? ' pos' : ''); };
    var can = selectable(r);
    return h('tr', { 'aria-selected': S.sel[r.key] ? 'true' : null },
      h('td', null, can ? h('input', { type: 'checkbox', 'aria-label': 'เลือก ' + r.item + ' ' + r.locator, checked: !!S.sel[r.key], onChange: function (e) {
        if (e.target.checked) S.sel[r.key] = 1; else delete S.sel[r.key]; render();
      } }) : null),
      h('td', { class: 'code', text: r.subinv }), h('td', { class: 'code', text: r.locator }),
      h('td', { class: 'code' }, r.item, r.flags.length ? h('div', { class: 'flags', text: r.flags.join(', ') }) : null),
      h('td', { text: r.uom }),
      h('td', { class: 'num', text: fmt(r.soh) }),
      h('td', { class: 'num' + (r.count == null ? ' empty' : ''), text: fmt(r.count) }),
      h('td', { class: cls(r.diff), text: signed(r.diff) }),
      h('td', { class: cls(r.pct) + (r.overTol ? '' : ''), style: r.overTol ? 'font-weight:600' : null, text: r.pct == null ? '—' : signed(r.pct, 2) }),
      h('td', { class: cls(r.value), text: signed(r.value, 2), title: r.needsAdmin ? 'เกินวงเงิน APPROVER' : null }, r.needsAdmin ? ' ⚑' : null),
      h('td', { class: 'num', text: r.tags + (r.unchecked ? ' (' + r.unchecked + ' รอตรวจ)' : '') }),
      h('td', null, badge(st[0], st[1])),
      h('td', { title: r.reason ? r.decidedBy + ': ' + r.reason : null }, ap ? badge(ap[0], ap[1]) : h('span', { class: 'empty', text: '—' }), r.batchId ? h('div', { class: 'meta m', text: r.batchId }) : null));
  }

  /* ───────── decision dialog ───────── */
  function openDecision(decision, keys) {
    var approve = decision === 'APPROVED';
    var rows = S.rep.rows.filter(function (r) { return keys.indexOf(r.key) >= 0; });
    var value = rows.reduce(function (a, r) { return a + (r.value || 0); }, 0);
    var overLimit = rows.filter(function (r) { return r.needsAdmin; }).length;
    var err = h('div', { class: 'err', role: 'alert' });
    var reason = h('textarea', { class: 'input', id: 'reason', rows: '3', maxlength: '500', placeholder: 'เช่น Pack 200 วางแยกชั้น / ฉลาก Pack ผิด / เบิกไม่ได้บันทึก' });
    var go = h('button', { class: 'btn ' + (approve ? 'primary' : 'danger'), text: approve ? 'ยืนยันอนุมัติ' : 'ยืนยันไม่อนุมัติ' });
    var close = function () { if (S.dialog) S.dialog.remove(); S.dialog = null; };
    go.addEventListener('click', function () {
      if (reason.value.trim().length < 5) { err.textContent = 'ระบุสาเหตุอย่างน้อย 5 ตัวอักษร เพื่อใช้ในรายงานและการตรวจสอบ'; reason.focus(); return; }
      go.disabled = true; go.textContent = 'กำลังบันทึก…';
      api('approveLines', { sessionId: S.sessionId, keys: keys, decision: decision, reason: reason.value.trim() }).then(function (res) {
        close();
        var fails = res.results.filter(function (x) { return !x.ok; });
        S.sel = {};
        if (fails.length) toast('บันทึก ' + res.done + ' รายการ · ไม่ผ่าน ' + fails.length + ' รายการ', uniq(fails.map(function (f) { return f.message; })).join(' · '), true);
        else toast((approve ? 'อนุมัติ ' : 'ไม่อนุมัติ ') + res.done + ' รายการแล้ว');
        return loadReport();
      }).catch(function (e) { err.textContent = e.message; go.disabled = false; go.textContent = approve ? 'ยืนยันอนุมัติ' : 'ยืนยันไม่อนุมัติ'; });
    });
    S.dialog = h('div', { class: 'dlg-back', onClick: function (e) { if (e.target === S.dialog) close(); } },
      h('div', { class: 'dlg', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'dlgt' },
        h('h2', { id: 'dlgt', text: (approve ? 'อนุมัติปรับยอด ' : 'ไม่อนุมัติ ') + rows.length + ' รายการ' }),
        h('div', { class: 'b' },
          h('div', { class: 'meta', text: 'มูลค่าส่วนต่างรวม ' + signed(value, 2) + ' บาท' }),
          approve && overLimit && S.auth.user.role !== 'ADMIN' ? h('div', { class: 'notice warn' }, h('b', { text: overLimit + ' รายการเกินวงเงิน APPROVER' }), h('span', { class: 'meta', text: 'รายการเหล่านี้จะไม่ถูกบันทึก ต้องให้ ADMIN อนุมัติ' })) : null,
          approve ? h('div', { class: 'meta', text: 'ก่อนอนุมัติ: ยืนยันกับฝ่ายบัญชี/ผู้ดูแล BOI กรณีปรับลดวัตถุดิบนำเข้า (มาตรา 36)' }) : null,
          h('label', { class: 'lbl', for: 'reason', text: 'สาเหตุ / ROOT CAUSE (บังคับ)' }), reason, err),
        h('div', { class: 'a' }, h('button', { class: 'btn', text: 'ยกเลิก', onClick: close }), go)));
    document.body.appendChild(S.dialog);
    setTimeout(function () { reason.focus(); }, 30);
  }
  function uniq(a) { return a.filter(function (x, i) { return a.indexOf(x) === i; }); }

  /* ───────── export ───────── */
  function exportPanel() {
    var n = S.rep.summary.approved;
    var stale = S.rep.rows.filter(function (r) { return r.approval === 'STALE'; }).length;
    return h('section', { class: 'panel' },
      h('h2', { text: 'ส่งออกไฟล์ปรับยอด (EBS)' }),
      h('div', { class: 'meta', text: 'รวมรายการที่อนุมัติแล้ว เป็นไฟล์ CSV สำหรับ Account Alias Receipt/Issue · เมื่อส่งออกแล้วรายการจะถูกล็อก ไม่ส่งซ้ำ' }),
      stale ? h('div', { class: 'meta', style: 'color:var(--warn)', text: stale + ' รายการยอดเปลี่ยนหลังอนุมัติ — จะไม่ถูกส่งออกจนกว่าจะอนุมัติใหม่' }) : null,
      h('div', { class: 'row' }, h('button', { class: 'btn primary', disabled: !n, text: 'สร้างไฟล์ปรับยอด (' + n + ' รายการ)', onClick: function (e) {
        if (!confirm('ส่งออก ' + n + ' รายการ และล็อกไม่ให้แก้ไข?')) return;
        e.target.disabled = true; e.target.textContent = 'กำลังสร้างไฟล์…';
        api('exportAdjustments', { sessionId: S.sessionId }).then(function (res) {
          S.lastExport = res; toast('สร้างชุด ' + res.batchId + ' แล้ว', res.rows.length + ' รายการ — กดดาวน์โหลดด้านล่าง'); return loadReport();
        }).catch(function (err) { toast('ส่งออกไม่สำเร็จ', err.message, true); render(); });
      } })),
      S.lastExport ? h('div', { class: 'dl' }, 'ไฟล์พร้อมแล้ว: ', downloadLink(S.lastExport)) : null);
  }

  function historyPanel() {
    var b = S.rep.batches || [];
    return h('section', { class: 'panel' },
      h('h2', { text: 'ประวัติการส่งออก' }),
      b.length ? h('div', { class: 'list' }, b.map(function (x) {
        var slot = h('span');
        return h('div', null, h('span', { class: 'grow' }, h('span', { class: 'm', style: 'font-weight:600', text: x.batchId }), h('br'),
          h('span', { class: 'meta', text: x.lines + ' รายการ · ' + x.at + ' · ' + x.by })), slot,
          h('button', { class: 'btn sm', text: 'ดาวน์โหลดอีกครั้ง', onClick: function (e) {
            e.target.disabled = true;
            api('exportBatch', { batchId: x.batchId }).then(function (res) { slot.replaceChildren(downloadLink(res)); e.target.remove(); })
              .catch(function (err) { e.target.disabled = false; toast('ดาวน์โหลดไม่สำเร็จ', err.message, true); });
          } }));
      })) : h('div', { class: 'meta', text: 'ยังไม่มีการส่งออกในรอบนี้' }));
  }

  /** Guard text cells a spreadsheet would read as a formula; keep real numbers numeric */
  function csvCell(v) {
    if (typeof v === 'number') return isFinite(v) ? String(v) : '';
    var s = v == null ? '' : String(v);
    if (/^[=+@\t\r]/.test(s) || /^-(?!\d)/.test(s)) s = "'" + s;
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  function csvBlob(head, rows) {
    var lines = [head.map(csvCell).join(',')].concat(rows.map(function (r) { return r.map(csvCell).join(','); }));
    return new Blob(['\uFEFF' + lines.join('\r\n') + '\r\n'], { type: 'text/csv;charset=utf-8' });
  }
  function link(blob, name, label) {
    var a = h('a', { href: URL.createObjectURL(blob), download: name, text: label || name });
    return a;
  }
  function downloadLink(res) {
    var head = ['ORGANIZATION_CODE', 'ITEM', 'SUBINVENTORY', 'LOCATOR', 'UOM', 'TRANSACTION_QTY', 'TRANSACTION_TYPE', 'ACCOUNT_ALIAS',
                'REASON', 'REFERENCE', 'SOH_QTY', 'COUNT_QTY', 'DIFF_VALUE', 'APPROVED_BY'];
    var rows = res.rows.map(function (r) {
      return [r.org, r.item, r.subinv, r.locator, r.uom, r.qty, r.txnType, r.alias, r.reason, r.reference, r.soh, r.count, r.value, r.approvedBy];
    });
    return link(csvBlob(head, rows), res.batchId + '.csv', res.batchId + '.csv (' + rows.length + ' รายการ)');
  }
  function downloadVariance(rows) {
    var head = ['SESSION_ID', 'SUBINV', 'LOCATOR', 'ITEM', 'UOM', 'SOH_QTY', 'COUNT_QTY', 'DIFF_QTY', 'DIFF_PCT', 'UNIT_COST', 'DIFF_VALUE',
                'TAGS', 'COUNT_STATUS', 'APPROVAL', 'DECIDED_BY', 'REASON', 'BATCH_ID', 'FLAGS'];
    var data = rows.map(function (r) {
      return [S.sessionId, r.subinv, r.locator, r.item, r.uom, r.soh, r.count == null ? '' : r.count, r.diff == null ? '' : r.diff,
              r.pct == null ? '' : r.pct, r.unitCost, r.value == null ? '' : r.value, r.tags, r.status, r.approval, r.decidedBy, r.reason, r.batchId, r.flags.join(' ')];
    });
    var a = link(csvBlob(head, data), 'Variance_' + S.sessionId + '_' + S.f.view + '.csv');
    a.style.display = 'none'; document.body.appendChild(a);
    try { a.click(); } finally { setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000); }
  }

  /* ───────── boot ───────── */
  function boot() {
    S.auth = store('apv_auth');
    if (S.auth && !(S.auth.user && S.auth.user.exp > Date.now())) { S.auth = null; unstore('apv_auth'); }
    render();
    if (S.auth) loadSessions().catch(function (e) { S.error = e.message; render(); });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
})();
