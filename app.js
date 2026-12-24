/* Stock Count PWA — v1.2.1
 * Offline-first count entry for Android PDAs (keyboard-wedge QR scanners).
 * Data lives in IndexedDB until it reaches the Apps Script API.
 */
(function () {
  'use strict';
  var CFG = window.APP_CONFIG || {};
  var APP_VERSION = '1.2.1'; // the code's own version — config.js may be older and must not hide an update

  /* ───────── Pure helpers (also exported for tests) ───────── */

  function normalizeCode(value) {
    var code = String(value == null ? '' : value).normalize('NFKC').replace(/[​-‏‪-‮⁠﻿\s]/g, '');
    return /^\d+$/.test(code) ? code.replace(/^0+(?=\d)/, '') : code;
  }

  function fmt(n) {
    var x = Number(n) || 0;
    try { return x.toLocaleString('en-US', { maximumFractionDigits: 3 }); }
    catch (e) { var p = String(Math.round(x * 1000) / 1000).split('.'); return p[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (p[1] ? '.' + p[1] : ''); }
  }

  /** Split a scanned label into item / pack qty / lot, driven by QR_Config from the sheet */
  function parseQr(raw, qr) {
    var text = String(raw == null ? '' : raw).replace(/[\r\n\t]+/g, '').trim();
    if (!text) return { ok: false, error: 'ไม่มีข้อมูลจากการสแกน' };
    qr = qr || {};
    var item, pack, lot;
    if (qr.REGEX) {
      var m;
      try { m = new RegExp(qr.REGEX).exec(text); } catch (e) { return { ok: false, error: 'REGEX ใน QR_Config ไม่ถูกต้อง — แจ้งผู้ดูแล' }; }
      if (!m || !m.groups) return { ok: false, error: 'รูปแบบ QR ไม่ตรงกับ QR_Config' };
      item = m.groups.item; pack = m.groups.pack; lot = m.groups.lot;
    } else {
      var parts = text.split(qr.DELIMITER || '|');
      var need = Number(qr.MIN_PARTS || 3);
      if (parts.length < need) return { ok: false, error: 'QR มี ' + parts.length + ' ส่วน ต้องมีอย่างน้อย ' + need + ' ส่วน' };
      var at = function (k, d) { var i = Number(qr[k] || d); return i > 0 ? parts[i - 1] : ''; };
      item = at('ITEM_POS', 1); pack = at('PACK_POS', 2); lot = at('LOT_POS', 3);
    }
    var packNum = Number(String(pack == null ? '' : pack).replace(/,/g, '').trim());
    item = String(item == null ? '' : item).trim();
    if (!item) return { ok: false, error: 'อ่าน Item จาก QR ไม่ได้' };
    if (!(packNum > 0)) return { ok: false, error: 'อ่าน Qty ต่อกล่องจาก QR ไม่ได้' };
    return { ok: true, item: item, pack: packNum, lot: String(lot == null ? '' : lot).trim(), raw: text };
  }

  function draftTotal(d) {
    var sum = 0;
    (d.lines || []).forEach(function (l) { sum += l.pack * l.boxes; });
    return Math.round((sum + (Number(d.loose) || 0)) * 1000) / 1000;
  }

  function draftFormula(d) {
    var parts = (d.lines || []).map(function (l) { return '(' + fmt(l.pack) + '×' + l.boxes + ')'; });
    parts.push(fmt(d.loose || 0));
    return parts.join(' + ') + ' = ' + fmt(draftTotal(d));
  }

  /** Apply one parsed scan to a draft. Returns an error string, or '' when applied. */
  function applyScan(d, p, uomFor) {
    if (d.item && normalizeCode(d.item) !== normalizeCode(p.item)) {
      return 'Item ' + p.item + ' ไม่ตรงกับ Tag นี้ (' + d.item + ') — บันทึก Tag ก่อน แล้วสแกนใหม่';
    }
    if (!d.item) { d.item = p.item; d.uom = uomFor(p.item); d.itemSource = p.src === 'MANUAL' ? 'SEARCH' : 'SCAN'; }
    var hit = null, add = p.boxes > 0 ? p.boxes : 1, src = p.src || 'SCAN';
    d.lines.forEach(function (l) { if (l.pack === p.pack) hit = l; });
    if (hit) hit.boxes += add;
    else { hit = { pack: p.pack, boxes: add, lots: [], raw: p.raw, src: [] }; d.lines.push(hit); }
    hit.src = hit.src || [];
    if (hit.src.indexOf(src) < 0) hit.src.push(src);
    if (p.lot && hit.lots.indexOf(p.lot) < 0) hit.lots.push(p.lot);
    d.lastScan = p.raw;
    return '';
  }

  function uuid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      var r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 3 | 8)).toString(16);
    });
  }

  /* ───────── Scan feedback: sound + vibration ───────── */
  // The scanner's own beep only says "a code was read". These tones say whether the app accepted it.
  var FX = { sound: true, vibrate: true }, audioCtx = null;
  var TONES = { ok: [[1760, 0.07]], save: [[1320, 0.08], [1760, 0.12]], err: [[330, 0.16], [0, 0.06], [330, 0.22]] };
  var BUZZ = { ok: 40, save: [40, 60, 40], err: [180, 80, 180] };
  function feedback(kind) {
    try {
      if (FX.vibrate && navigator.vibrate) navigator.vibrate(BUZZ[kind] || 40);
      if (!FX.sound) return;
      var AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      audioCtx = audioCtx || new AC();
      if (audioCtx.state === 'suspended') audioCtx.resume();
      var t = audioCtx.currentTime;
      (TONES[kind] || TONES.ok).forEach(function (tone) {
        var dur = tone[1];
        if (tone[0]) {
          var o = audioCtx.createOscillator(), g = audioCtx.createGain();
          o.type = kind === 'err' ? 'square' : 'sine';
          o.frequency.value = tone[0];
          g.gain.setValueAtTime(0.0001, t);
          g.gain.exponentialRampToValueAtTime(0.25, t + 0.01);
          g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
          o.connect(g); g.connect(audioCtx.destination);
          o.start(t); o.stop(t + dur + 0.02);
        }
        t += dur;
      });
    } catch (e) { /* feedback is a convenience: never block counting */ }
  }

  window.__stockCountTest = { parseQr: parseQr, applyScan: applyScan, draftTotal: draftTotal, draftFormula: draftFormula, normalizeCode: normalizeCode, fmt: fmt };
  if (window.__STOCKCOUNT_TEST_ONLY__) return;

  /* ───────── IndexedDB ───────── */

  var dbp = null;
  function db() {
    if (dbp) return dbp;
    dbp = new Promise(function (res, rej) {
      var r = indexedDB.open('stock-count', 1);
      r.onupgradeneeded = function () {
        var d = r.result;
        d.createObjectStore('kv');
        d.createObjectStore('tags', { keyPath: 'clientTagId' });
      };
      r.onsuccess = function () { res(r.result); };
      r.onerror = function () { rej(r.error); };
    });
    return dbp;
  }
  function tx(store, mode, fn) {
    return db().then(function (d) {
      return new Promise(function (res, rej) {
        var t = d.transaction(store, mode), s = t.objectStore(store), out;
        var req = fn(s);
        if (req) req.onsuccess = function () { out = req.result; };
        t.oncomplete = function () { res(out); };
        t.onerror = function () { rej(t.error); };
        t.onabort = function () { rej(t.error || new Error('บันทึกในเครื่องไม่สำเร็จ')); };
      });
    });
  }
  var kvGet = function (k) { return tx('kv', 'readonly', function (s) { return s.get(k); }); };
  var kvSet = function (k, v) { return tx('kv', 'readwrite', function (s) { return s.put(v, k); }); };
  var kvDel = function (k) { return tx('kv', 'readwrite', function (s) { return s.delete(k); }); };
  var tagPut = function (t) { return tx('tags', 'readwrite', function (s) { return s.put(t); }); };
  var tagDel = function (id) { return tx('tags', 'readwrite', function (s) { return s.delete(id); }); };
  var tagAll = function () { return tx('tags', 'readonly', function (s) { return s.getAll(); }).then(function (a) { return a || []; }); };

  /* ───────── State ───────── */

  var S = {
    view: 'boot', auth: null, master: null, online: false, syncing: false, busy: false,
    ctx: { sessionId: '', subinv: '', locator: '', locked: false, search: '' },
    status: null, draft: null, tags: [], releases: [], kbd: false,
    chk: { list: null, tag: null, draft: null, result: null, note: '' }
  };
  var itemMap = {};

  function newDraft() { return { clientTagId: uuid(), item: '', uom: '', lines: [], loose: 0, lastScan: '', err: '' }; }
  function uomFor(item) { var r = itemMap[normalizeCode(item)]; return r ? r[2] : 'PCS'; }
  function descFor(item) { var r = itemMap[normalizeCode(item)]; return r ? r[1] : ''; }
  function myTags() { var me = S.auth && S.auth.user.id; return S.tags.filter(function (t) { return t.counterId === me; }); }
  function tokenValid() { return S.auth && S.auth.user.exp > Date.now(); }

  function setMaster(m) {
    S.master = m;
    itemMap = {};
    (m.items || []).forEach(function (r) { itemMap[normalizeCode(r[0])] = r; });
  }

  /* ───────── API ───────── */

  function api(action, payload) {
    if (!CFG.API_URL || /PASTE_/.test(CFG.API_URL)) return Promise.reject(apiErr('CONFIG', 'ยังไม่ได้ตั้งค่า API_URL ใน config.js'));
    var ctl = window.AbortController ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctl) ctl.abort(); }, (CFG.REQUEST_TIMEOUT_SEC || 25) * 1000);
    return fetch(CFG.API_URL, {
      method: 'POST', redirect: 'follow', signal: ctl ? ctl.signal : undefined,
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ action: action, token: S.auth ? S.auth.token : '', payload: payload || {} })
    }).then(function (res) {
      return res.text().then(function (txt) {
        var j;
        try { j = JSON.parse(txt); } catch (e) { throw apiErr('NOT_JSON', 'API ตอบกลับไม่ใช่ JSON — ตรวจการ Deploy ให้เป็น Anyone และใช้ลิงก์ /exec'); }
        setOnline(true);
        if (!j.ok) throw apiErr(j.code || 'ERROR', j.message || 'เกิดข้อผิดพลาด');
        return j.data;
      });
    }, function (e) {
      setOnline(false);
      throw apiErr('OFFLINE', e && e.name === 'AbortError' ? 'Server ตอบช้าเกินไป' : 'ไม่มีสัญญาณ หรือเชื่อมต่อ Server ไม่ได้');
    }).finally(function () { clearTimeout(timer); });
  }
  function apiErr(code, msg) { var e = new Error(msg); e.code = code; return e; }

  function setOnline(v) {
    if (S.online === v) return;
    S.online = v;
    var el = document.getElementById('net');
    if (el) el.replaceWith(netBadge());
    if (v) setTimeout(syncNow, 300);
  }

  /* ───────── Sync ───────── */

  function syncNow() {
    if (S.syncing || !S.auth) return Promise.resolve();
    if (!tokenValid()) { render(); return Promise.resolve(); }
    var pending = myTags().filter(function (t) { return t.status === 'PENDING'; });
    var rel = S.releases.filter(function (r) { return r.userId === S.auth.user.id; });
    if (!pending.length && !rel.length) return Promise.resolve();
    S.syncing = true; refreshSyncBadge();
    var max = (S.master && S.master.config && S.master.config.maxBatch) || 50;
    var batches = [];
    for (var i = 0; i < pending.length; i += max) batches.push(pending.slice(i, i + max));

    var chain = Promise.resolve();
    batches.forEach(function (batch) {
      chain = chain.then(function () {
        return api('syncTags', { tags: batch.map(toPayload) }).then(function (data) {
          return Promise.all(data.results.map(function (r) {
            var t = S.tags.filter(function (x) { return x.clientTagId === r.clientTagId; })[0];
            if (!t) return null;
            if (r.status === 'OK' || r.status === 'DUPLICATE') { t.status = 'SYNCED'; t.tagNo = r.tagNo; t.message = (r.flags || []).join(', '); t.syncedAt = new Date().toISOString(); }
            else { t.status = 'REJECTED'; t.message = r.message; }
            return tagPut(t);
          }));
        });
      });
    });
    rel.forEach(function (r) {
      chain = chain.then(function () {
        return api('releaseLocator', r).then(function () {
          S.releases = S.releases.filter(function (x) { return x !== r; });
          return kvSet('releases', S.releases);
        });
      });
    });
    return chain.catch(function (e) {
      if (e.code === 'AUTH') { S.auth.user.exp = 0; kvSet('auth', S.auth); }
      if (e.code !== 'OFFLINE') toast('ส่งข้อมูลไม่สำเร็จ', e.message, true);
    }).then(function () {
      S.syncing = false;
      pruneSynced();
      if (S.view === 'queue' || S.view === 'home') render(); else refreshSyncBadge();
    });
  }

  function toPayload(t) {
    return { clientTagId: t.clientTagId, sessionId: t.sessionId, subinv: t.subinv, locator: t.locator, item: t.item, uom: t.uom,
             loose: t.loose, total: t.total, countedAt: t.countedAt, note: t.note || '',
             itemSource: t.itemSource || 'SCAN',
             lines: t.lines.map(function (l, i) { return { lineId: t.clientTagId + '-' + (i + 1), pack: l.pack, boxes: l.boxes, lots: l.lots.join(','), raw: l.raw, src: (l.src || ['SCAN']).join(',') }; }) };
  }

  /** Keep the last 200 synced tags on the device; older ones are already on the server */
  function pruneSynced() {
    var synced = S.tags.filter(function (t) { return t.status === 'SYNCED'; })
      .sort(function (a, b) { return String(b.syncedAt).localeCompare(String(a.syncedAt)); });
    synced.slice(200).forEach(function (t) { tagDel(t.clientTagId); S.tags.splice(S.tags.indexOf(t), 1); });
  }

  /* ───────── DOM helpers ───────── */

  function h(tag, props) {
    var el = document.createElement(tag);
    props = props || {};
    Object.keys(props).forEach(function (k) {
      var v = props[k];
      if (v == null || v === false) return;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === 'value') el.value = v;
      else el.setAttribute(k, v === true ? '' : v);
    });
    for (var i = 2; i < arguments.length; i++) add(el, arguments[i]);
    return el;
  }
  function add(el, kid) {
    if (kid == null || kid === false) return;
    if (Array.isArray(kid)) { kid.forEach(function (k) { add(el, k); }); return; }
    el.appendChild(typeof kid === 'object' ? kid : document.createTextNode(String(kid)));
  }
  var mono = function (t, cls) { return h('span', { class: 'm' + (cls ? ' ' + cls : ''), text: t }); };
  var badge = function (t, kind) { return h('span', { class: 'badge b-' + kind, text: t }); };

  function netBadge() {
    var pending = S.auth ? myTags().filter(function (t) { return t.status === 'PENDING'; }).length : 0;
    var txt = S.syncing ? 'กำลังส่ง…' : (S.online ? 'Online' : 'Offline') + (pending ? ' · ' + pending + ' รอส่ง' : '');
    var b = badge(txt, S.syncing ? 'info' : S.online ? (pending ? 'warn' : 'ok') : 'warn');
    b.id = 'net';
    return b;
  }
  function refreshSyncBadge() { var el = document.getElementById('net'); if (el) el.replaceWith(netBadge()); }

  var toastTimer;
  function toast(title, msg, isErr) {
    var t = document.getElementById('toast');
    t.className = isErr ? 'err' : 'ok';
    t.replaceChildren(h('b', { text: title }), msg ? h('div', { class: 'meta', text: msg }) : null);
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.hidden = true; }, isErr ? 6000 : 3000);
  }

  function topbar(title, sub, back) {
    return h('header', { class: 'top' },
      back ? h('button', { class: 'btn ghost icon', 'aria-label': 'กลับ', onClick: back, style: 'margin-left:-12px' },
        h('svg', null)) : null,
      h('div', { class: 't' }, h('h1', { text: title }), sub ? h('div', { class: 'meta' }, sub) : null),
      netBadge());
  }

  function render() {
    var app = document.getElementById('app');
    var view;
    try {
      view = ({ login: viewLogin, home: viewHome, count: viewCount, queue: viewQueue, checker: viewChecker })[S.view]();
    } catch (e) {
      console.error(e);
      view = h('div', { class: 'body' }, h('div', { class: 'notice risk' }, h('b', { text: 'แสดงหน้าจอไม่ได้' }),
        h('div', { class: 'meta', text: String(e && e.message || e) })),
        h('button', { class: 'btn', text: 'กลับหน้าแรก', onClick: function () { go('home'); } }));
    }
    view.classList.add('view');
    app.replaceChildren(view);
    fixBackIcons(app);
    if (S.view === 'count' || (S.view === 'checker' && S.chk.tag && !S.chk.result)) focusScan();
  }
  function go(v) { S.view = v; render(); window.scrollTo(0, 0); }

  // SVG must be created in the SVG namespace
  function fixBackIcons(root) {
    root.querySelectorAll('header.top button[aria-label="กลับ"] svg').forEach(function (old) {
      var ns = 'http://www.w3.org/2000/svg';
      var s = document.createElementNS(ns, 'svg');
      s.setAttribute('width', '20'); s.setAttribute('height', '20'); s.setAttribute('viewBox', '0 0 24 24');
      s.setAttribute('fill', 'none'); s.setAttribute('stroke', 'currentColor'); s.setAttribute('stroke-width', '1.5');
      s.setAttribute('aria-hidden', 'true');
      var p = document.createElementNS(ns, 'path'); p.setAttribute('d', 'M15 18l-6-6 6-6'); s.appendChild(p);
      old.replaceWith(s);
    });
  }

  function focusScan() {
    setTimeout(function () {
      var a = document.activeElement;
      if (a && a.id !== 'scan' && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || a.tagName === 'SELECT')) return;
      var s = document.getElementById('scan');
      if (s) s.focus({ preventScroll: true });
    }, 30);
  }

  /* ───────── View: Login ───────── */

  function viewLogin() {
    var err = h('div', { class: 'err', role: 'alert' });
    var uid = h('input', { class: 'input mono', id: 'uid', autocomplete: 'username', autocapitalize: 'characters', value: (S.auth && S.auth.user.id) || '' });
    var pin = h('input', { class: 'input mono', id: 'pin', type: 'password', inputmode: 'numeric', autocomplete: 'current-password', maxlength: '8' });
    var btn = h('button', { class: 'btn primary', type: 'submit', text: 'เข้าสู่ระบบ' });
    var form = h('form', { class: 'body', onSubmit: function (e) {
      e.preventDefault();
      err.textContent = ''; btn.disabled = true; btn.textContent = 'กำลังตรวจสอบ…';
      api('login', { userId: uid.value, pin: pin.value }).then(function (d) {
        S.auth = { token: d.token, user: d.user };
        return kvSet('auth', S.auth).then(loadMaster).then(function () { go('home'); syncNow(); });
      }).catch(function (e2) {
        err.textContent = e2.message; btn.disabled = false; btn.textContent = 'เข้าสู่ระบบ';
      });
    } },
      h('div', { class: 'stack' }, h('label', { class: 'lbl', for: 'uid', text: 'รหัสผู้ใช้' }), uid),
      h('div', { class: 'stack' }, h('label', { class: 'lbl', for: 'pin', text: 'PIN' }), pin),
      err, btn,
      h('div', { class: 'meta', text: 'ต้องมีสัญญาณตอน Login · หลัง Login นับต่อแบบ Offline ได้' }),
      h('div', { class: 'meta', text: 'Version ' + APP_VERSION }));
    setTimeout(function () { (uid.value ? pin : uid).focus(); }, 30);
    return h('div', null, topbar('Stock Count', 'Login'), form);
  }

  function loadMaster() {
    return api('bootstrap').then(function (m) {
      setMaster(m);
      S.auth.user = m.user;
      return kvSet('master', m);
    });
  }

  /* ───────── View: Home (session + locator) ───────── */

  function viewHome() {
    var u = S.auth.user, m = S.master;
    var isChecker = u.role === 'CHECKER';
    var sessions = (m && m.sessions) || [];
    if (!S.ctx.sessionId && sessions.length === 1) S.ctx.sessionId = sessions[0].id;
    var zones = [];
    (m.locators || []).forEach(function (l) { if (l.zone && zones.indexOf(l.zone) < 0) zones.push(l.zone); });
    zones.sort();
    if (S.ctx.zone && zones.indexOf(S.ctx.zone) < 0) S.ctx.zone = '';
    var inZone = (m.locators || []).filter(function (l) { return !S.ctx.zone || l.zone === S.ctx.zone; });
    var subinvs = [];
    inZone.forEach(function (l) { if (subinvs.indexOf(l.subinv) < 0) subinvs.push(l.subinv); });
    if (subinvs.indexOf(S.ctx.subinv) < 0) S.ctx.subinv = subinvs[0] || '';
    var q = S.ctx.search.trim().toUpperCase();
    var locs = inZone.filter(function (l) { return l.subinv === S.ctx.subinv && (!q || l.locator.toUpperCase().indexOf(q) >= 0); });
    var st = S.status && S.status.sessionId === S.ctx.sessionId ? S.status : null;

    var pending = myTags().filter(function (t) { return t.status === 'PENDING'; }).length;
    var rejected = myTags().filter(function (t) { return t.status === 'REJECTED'; }).length;

    var body = h('div', { class: 'body' },
      !tokenValid() ? h('div', { class: 'notice warn' }, h('b', { text: 'Login หมดอายุ' }),
        h('div', { class: 'meta', text: 'นับต่อได้ แต่ต้อง Login ใหม่เมื่อมีสัญญาณเพื่อส่งข้อมูล' }),
        h('button', { class: 'btn sm', text: 'Login ใหม่', onClick: function () { go('login'); } })) : null,
      rejected ? h('button', { class: 'notice risk', style: 'text-align:left;font:inherit', onClick: function () { go('queue'); } },
        h('b', { text: rejected + ' Tag ส่งไม่ผ่าน' }), h('span', { class: 'meta', text: 'แตะเพื่อดูรายละเอียด' })) : null,

      h('section', { class: 'section' },
        h('label', { class: 'lbl', for: 'ses', text: 'รอบนับ (SESSION)' }),
        sessions.length ? h('select', { class: 'input mono', id: 'ses', onChange: function (e) { S.ctx.sessionId = e.target.value; S.status = null; render(); refreshStatus(); } },
          sessions.length > 1 ? h('option', { value: '', text: '— เลือกรอบนับ —' }) : null,
          sessions.map(function (s) { var o = h('option', { value: s.id, text: s.name + (s.cutoff ? ' · Cut-off ' + s.cutoff : '') }); if (s.id === S.ctx.sessionId) o.selected = true; return o; }))
          : h('div', { class: 'notice warn' }, h('b', { text: 'ไม่มีรอบนับที่เปิดอยู่' }), h('span', { class: 'meta', text: 'แจ้งหัวหน้าให้เปิดรอบนับในชีต Sessions' }))),

      h('section', { class: 'section' },
        h('div', { class: 'row' },
          h('label', { class: 'lbl grow', for: 'sub', text: 'เลือก LOCATOR' }),
          st ? h('span', { class: 'meta', text: 'สถานะ ณ ' + new Date(st.at).toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit' }) }) : null),
        zones.length ? h('div', { class: 'stack' }, h('label', { class: 'lbl', for: 'zone', text: 'โซนที่รับผิดชอบ' }),
          h('select', { class: 'input', id: 'zone', onChange: function (e) {
            S.ctx.zone = e.target.value; S.ctx.locator = ''; S.ctx.search = ''; kvSet('ctx', S.ctx); render();
          } }, h('option', { value: '', text: 'ทุกโซน (' + (m.locators || []).length + ' Locator)' }),
            zones.map(function (z) {
              var n = (m.locators || []).filter(function (l) { return l.zone === z; }).length;
              var o = h('option', { value: z, text: 'โซน ' + z + ' (' + n + ' Locator)' }); if (z === S.ctx.zone) o.selected = true; return o;
            }))) : null,
        h('select', { class: 'input mono', id: 'sub', 'aria-label': 'Subinventory', onChange: function (e) { S.ctx.subinv = e.target.value; S.ctx.locator = ''; render(); } },
          subinvs.map(function (s) { var o = h('option', { value: s, text: s }); if (s === S.ctx.subinv) o.selected = true; return o; })),
        h('input', { class: 'input mono', id: 'locq', placeholder: 'ค้นหา Locator เช่น A-03', value: S.ctx.search, 'aria-label': 'ค้นหา Locator',
          onInput: function (e) { S.ctx.search = e.target.value; var pos = e.target.selectionStart; render(); var el = document.getElementById('locq'); el.focus(); el.setSelectionRange(pos, pos); } }),
        h('div', { class: 'list' },
          locs.length ? locs.slice(0, 80).map(function (l) {
            var holder = st && st.locks[l.locator], done = st && st.done[l.locator], n = st && st.tagCounts[l.locator];
            var b = holder ? (holder === u.id ? badge('กำลังนับ · คุณ', 'warn') : badge('ล็อกโดย ' + holder, 'risk'))
              : done ? badge('ปิดแล้ว' + (n ? ' · ' + n + ' Tag' : ''), 'ok')
              : n ? badge(n + ' Tag', 'info') : st ? badge('ยังไม่นับ', 'mute') : null;
            return h('button', { type: 'button', 'aria-current': l.locator === S.ctx.locator ? 'true' : null,
              onClick: function () { S.ctx.locator = l.locator; render(); } }, h('span', { class: 'm grow', text: l.locator }), b);
          }) : h('div', { class: 'empty', text: q ? 'ไม่พบ Locator ที่ค้นหา' : 'ไม่มี Locator ใน Subinventory นี้' })),
        locs.length > 80 ? h('div', { class: 'meta', text: 'แสดง 80 จาก ' + locs.length + ' รายการ — พิมพ์ค้นหาเพื่อกรอง' }) : null,
        h('div', { class: 'row' },
          h('span', { class: 'meta grow', text: 'Master โหลดล่าสุด ' + fmtTime(m.loadedAt) }),
          h('button', { class: 'btn sm', text: 'โหลดใหม่', disabled: S.busy, onClick: function () {
            S.busy = true; render();
            loadMaster().then(refreshStatus).then(function () { toast('โหลด Master สำเร็จ'); })
              .catch(function (e) { toast('โหลดไม่สำเร็จ', e.message, true); })
              .then(function () { S.busy = false; render(); });
          } })))
    );

    var fxBtn = function (key, label) {
      return h('button', { class: 'btn sm', type: 'button', 'aria-pressed': FX[key] ? 'true' : 'false',
        text: label + (FX[key] ? ' : เปิด' : ' : ปิด'), onClick: function () {
          FX[key] = !FX[key]; kvSet('fx', FX); if (FX[key]) feedback('ok'); render();
        } });
    };
    body.appendChild(h('section', { class: 'section' },
      h('h2', { class: 'lbl', style: 'margin:0', text: 'การแจ้งเตือนตอนสแกน' }),
      h('div', { class: 'seg' }, fxBtn('sound', 'เสียง'), fxBtn('vibrate', 'สั่น')),
      h('div', { class: 'meta', text: 'เสียงสั้น 1 ครั้ง = รับแล้ว · เสียงต่ำ 2 ครั้ง + สั่นยาว = อ่านไม่ได้ / Item ไม่ตรง' })));

    var foot = h('footer', { class: 'bar' },
      h('button', { class: 'btn', text: 'Tag ในเครื่อง' + (pending ? ' (' + pending + ')' : ''), onClick: function () { go('queue'); } }),
      h('button', { class: 'btn primary wide', disabled: !S.ctx.sessionId || !S.ctx.locator || S.busy,
        text: S.ctx.locator ? (isChecker ? 'ตรวจ ' : 'เริ่มนับ ') + S.ctx.locator : 'เลือก Locator ก่อน',
        onClick: isChecker ? startChecker : startCount }));

    return h('div', null,
      topbar('Stock Count', [mono(u.id), ' · ' + (isChecker ? 'Checker' : u.role === 'ADMIN' ? 'Admin' : 'Counter') + ' · ',
        h('button', { class: 'btn ghost', style: 'height:auto;padding:0;font-size:12px;color:var(--accent)', text: 'ออกจากระบบ', onClick: logout })]),
      body, foot);
  }

  function fmtTime(iso) {
    var d = new Date(iso);
    if (isNaN(d)) return '—';
    try { return d.toLocaleString('th-TH', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }); }
    catch (e) { return d.toISOString().slice(0, 16).replace('T', ' '); }
  }

  function refreshStatus() {
    if (!S.ctx.sessionId || !tokenValid()) return Promise.resolve();
    var sid = S.ctx.sessionId;
    return api('locatorStatus', { sessionId: sid }).then(function (d) {
      d.sessionId = sid; d.at = Date.now(); S.status = d;
      if (S.view === 'home') render();
    }).catch(function () { /* offline: keep last known status */ });
  }

  function logout() {
    var pending = myTags().filter(function (t) { return t.status === 'PENDING'; }).length;
    if (pending && !confirm('ยังมี ' + pending + ' Tag ที่ยังไม่ได้ส่ง ข้อมูลจะยังอยู่ในเครื่องและส่งเมื่อคุณ Login อีกครั้ง\nออกจากระบบหรือไม่?')) return;
    if (S.draft && (S.draft.lines.length || S.draft.loose) && !confirm('มียอดนับที่ยังไม่บันทึก Tag จะถูกล้าง ออกจากระบบหรือไม่?')) return;
    S.auth.token = ''; S.auth.user.exp = 0;
    S.draft = null; kvDel('draft');
    kvSet('auth', S.auth).then(function () { go('login'); });
  }

  /* ───────── View: Count entry ───────── */

  function startCount() {
    var sid = S.ctx.sessionId, loc = S.ctx.locator;
    S.busy = true; render();
    var proceed = function (locked) {
      S.busy = false; S.ctx.locked = locked;
      return kvGet('draft').then(function (d) {
        S.draft = d && d.locator === loc && d.sessionId === sid ? d : newDraft();
        S.draft.sessionId = sid; S.draft.locator = loc; S.draft.subinv = S.ctx.subinv;
        kvSet('ctx', S.ctx);
        go('count');
        if (!locked) toast('ยังไม่ได้ล็อก Locator', 'ไม่มีสัญญาณ — นับต่อได้ ระบบจะตรวจซ้ำตอนส่งข้อมูล', true);
      });
    };
    if (!tokenValid()) return proceed(false);
    api('lockLocator', { sessionId: sid, locator: loc }).then(function () { return proceed(true); }).catch(function (e) {
      if (e.code === 'OFFLINE') return proceed(false);
      S.busy = false; render(); toast('เริ่มนับไม่ได้', e.message, true);
    });
  }

  function saveDraft() { if (S.draft) kvSet('draft', S.draft); }

  function handleScan(raw, d, onChange, fixedItem, src) {
    var p = parseQr(raw, S.master.qr);
    if (p.ok) p.src = src || 'SCAN';
    if (!p.ok) {
      // A bare item code (typed or from a barcode) selects the item without adding a box
      var code = normalizeCode(raw);
      if (code && itemMap[code] && !d.lines.length && (!fixedItem || normalizeCode(fixedItem) === code)) {
        d.item = itemMap[code][0]; d.uom = itemMap[code][2]; d.itemSource = 'SCAN'; d.err = ''; d.lastScan = String(raw).trim();
        d.info = 'เลือก Item แล้ว — สแกนกล่อง หรือเพิ่ม Pack เอง';
        feedback('ok');
      } else { d.err = p.error + ' — ตรวจฉลากแล้วสแกนใหม่'; d.info = ''; feedback('err'); }
      return onChange();
    }
    if (fixedItem && normalizeCode(p.item) !== normalizeCode(fixedItem)) {
      d.err = 'Item ' + p.item + ' ไม่ใช่ Item ของ Tag นี้ (' + fixedItem + ')'; d.info = '';
      feedback('err');
      return onChange();
    }
    d.err = applyScan(d, p, uomFor); d.info = '';
    feedback(d.err ? 'err' : 'ok');
    onChange();
  }

  /* ───────── Item search (pick from Item_Master — no free typing of codes) ───────── */
  var IS = { open: false, q: '' };
  function searchItems(q) {
    q = String(q || '').trim();
    if (q.length < 2) return [];
    var key = normalizeCode(q).toUpperCase(), low = q.toLowerCase(), out = [];
    var all = (S.master && S.master.items) || [];
    for (var i = 0; i < all.length && out.length < 200; i++) {
      var r = all[i], code = String(r[0]).toUpperCase();
      var at = code.indexOf(key);
      if (at >= 0 || String(r[1]).toLowerCase().indexOf(low) >= 0) out.push({ r: r, rank: at === 0 ? 0 : at > 0 ? 1 : 2 });
    }
    return out.sort(function (a, b) { return a.rank - b.rank || String(a.r[0]).localeCompare(String(b.r[0])); }).slice(0, 30).map(function (x) { return x.r; });
  }
  function itemPicker(d, onChange) {
    var res = searchItems(IS.q);
    var input = h('input', { class: 'input mono', id: 'itemq', value: IS.q, autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false',
      placeholder: 'พิมพ์รหัสหรือชื่อ อย่างน้อย 2 ตัว', 'aria-label': 'ค้นหา Item',
      onInput: function (e) { IS.q = e.target.value; var pos = e.target.selectionStart; render(); var el = document.getElementById('itemq'); if (el) { el.focus(); el.setSelectionRange(pos, pos); } } });
    return h('div', { class: 'card stack', style: 'border-color:var(--accent)' },
      h('div', { class: 'row' }, h('label', { class: 'lbl grow', for: 'itemq', text: 'ค้นหา ITEM แล้วแตะเลือก' }),
        h('button', { class: 'btn sm ghost', type: 'button', text: 'ปิด', onClick: function () { IS.open = false; IS.q = ''; render(); } })),
      input,
      IS.q.trim().length < 2 ? h('div', { class: 'meta', text: 'ค้นหาจาก Item Master ' + fmt(((S.master && S.master.items) || []).length) + ' รายการ' })
        : h('div', { class: 'list', style: 'max-height:320px;overflow-y:auto' }, res.length ? res.map(function (r) {
          return h('button', { type: 'button', onClick: function () {
            d.item = r[0]; d.uom = r[2] || 'PCS'; d.itemSource = 'SEARCH'; d.err = '';
            d.info = 'เลือก ' + r[0] + ' แล้ว — สแกนกล่อง หรือใส่ Pack เอง'; d.lastScan = 'เลือกจากรายการ';
            IS.open = false; IS.q = ''; feedback('ok'); onChange();
          } }, h('span', { class: 'grow' }, h('span', { class: 'm', style: 'font-weight:600', text: r[0] }), h('br'), h('span', { class: 'meta', text: r[1] || '—' })),
            h('span', { class: 'meta', text: r[2] || 'PCS' }));
        }) : h('div', { class: 'empty', text: 'ไม่พบ Item — ตรวจตัวสะกด หรือแจ้งผู้ดูแลให้เพิ่มใน Item_Master' })));
  }
  /** Pack sizes already seen for this item on this device: tap to fill, fewer typing errors */
  function knownPacks(d) {
    var key = normalizeCode(d.item), seen = [];
    var addP = function (p) { if (seen.indexOf(p) < 0) seen.push(p); };
    d.lines.forEach(function (l) { addP(l.pack); });
    S.tags.forEach(function (t) { if (normalizeCode(t.item) === key) t.lines.forEach(function (l) { addP(l.pack); }); });
    return seen.sort(function (a, b) { return b - a; }).slice(0, 6);
  }

  /* ───────── Camera scan (BarcodeDetector, falls back to bundled jsQR) ───────── */
  var CAM = null;
  function openCamera(onCode, statusText) {
    if (CAM) return;
    var overlay = h('div', { class: 'cam', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'สแกนด้วยกล้อง' });
    var video = h('video', { playsinline: true, muted: true, autoplay: true });
    var msg = h('div', { class: 'cam-msg', role: 'status', text: 'กำลังเปิดกล้อง…' });
    var torchBtn = h('button', { class: 'btn', type: 'button', text: 'ไฟฉาย', hidden: true });
    var closeBtn = h('button', { class: 'btn primary wide', type: 'button', text: 'ปิดกล้อง' });
    overlay.appendChild(h('div', { class: 'cam-view' }, video, h('div', { class: 'cam-frame', 'aria-hidden': 'true' })));
    overlay.appendChild(h('div', { class: 'cam-bar' }, msg, h('div', { class: 'row' }, torchBtn, closeBtn)));
    document.body.appendChild(overlay);
    CAM = { overlay: overlay, stream: null, timer: null, last: '', lastSeen: 0, torch: false, busy: false };
    var stop = function () {
      if (!CAM) return;
      clearTimeout(CAM.timer);
      if (CAM.stream) CAM.stream.getTracks().forEach(function (t) { t.stop(); });
      CAM.overlay.remove(); CAM = null;
      document.removeEventListener('visibilitychange', onHide);
      focusScan();
    };
    var onHide = function () { if (document.hidden) stop(); };
    document.addEventListener('visibilitychange', onHide);
    closeBtn.addEventListener('click', stop);
    var show = function (t, kind) { msg.textContent = t; msg.className = 'cam-msg' + (kind ? ' ' + kind : ''); };

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      show('เบราว์เซอร์นี้เปิดกล้องไม่ได้ — ต้องเปิดแอปผ่านลิงก์ https และใช้ Chrome', 'err'); return;
    }
    var detector = null;
    var ready = Promise.resolve();
    if ('BarcodeDetector' in window) {
      ready = window.BarcodeDetector.getSupportedFormats().then(function (f) {
        var want = ['qr_code', 'data_matrix', 'code_128'].filter(function (x) { return f.indexOf(x) >= 0; });
        if (want.indexOf('qr_code') >= 0) detector = new window.BarcodeDetector({ formats: want });
      }).catch(function () { detector = null; });
    }
    var canvas = document.createElement('canvas'), ctx2d = canvas.getContext('2d', { willReadFrequently: true });
    var readFrame = function () {
      if (detector) return detector.detect(video).then(function (r) { return r.length ? String(r[0].rawValue || '') : ''; });
      if (!window.jsQR) return Promise.resolve('');
      var w = video.videoWidth, hgt = video.videoHeight;
      if (!w) return Promise.resolve('');
      var scale = Math.min(1, 720 / Math.max(w, hgt));
      canvas.width = Math.round(w * scale); canvas.height = Math.round(hgt * scale);
      ctx2d.drawImage(video, 0, 0, canvas.width, canvas.height);
      var img = ctx2d.getImageData(0, 0, canvas.width, canvas.height);
      var code = window.jsQR(img.data, img.width, img.height, { inversionAttempts: 'attemptBoth' });
      return Promise.resolve(code ? code.data : '');
    };
    var loop = function () {
      if (!CAM) return;
      readFrame().then(function (text) {
        if (!CAM) return;
        var now = Date.now();
        if (text) {
          // Same label still in view → ignore; it counts again only after it has left the frame
          if (text === CAM.last && now - CAM.lastSeen < 900) { CAM.lastSeen = now; }
          else {
            CAM.last = text; CAM.lastSeen = now;
            var r = onCode(text);
            show(r.ok ? r.text : r.error, r.ok ? 'ok' : 'err');
          }
        }
      }).catch(function () { /* a failed frame is skipped */ }).then(function () {
        if (CAM) CAM.timer = setTimeout(loop, detector ? 120 : 180);
      });
    };
    ready.then(function () {
      return navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
    }).then(function (stream) {
      if (!CAM) { stream.getTracks().forEach(function (t) { t.stop(); }); return; }
      CAM.stream = stream; video.srcObject = stream;
      return video.play().then(function () {
        if (!detector && !window.jsQR) { show('ตัวอ่าน QR ยังไม่โหลด — เปิดแอปตอนมีสัญญาณ 1 ครั้งแล้วลองใหม่', 'err'); return; }
        show(statusText());
        var track = stream.getVideoTracks()[0];
        var caps = track.getCapabilities ? track.getCapabilities() : {};
        if (caps.torch) {
          torchBtn.hidden = false;
          torchBtn.addEventListener('click', function () {
            CAM.torch = !CAM.torch;
            track.applyConstraints({ advanced: [{ torch: CAM.torch }] }).catch(function () {});
            torchBtn.setAttribute('aria-pressed', CAM.torch ? 'true' : 'false');
          });
        }
        loop();
      });
    }).catch(function (e) {
      var n = e && e.name;
      show(n === 'NotAllowedError' ? 'ไม่ได้รับสิทธิ์ใช้กล้อง — แตะไอคอนหน้าแถบที่อยู่ › สิทธิ์ › กล้อง › อนุญาต'
        : n === 'NotFoundError' ? 'ไม่พบกล้องในเครื่องนี้' : n === 'NotReadableError' ? 'กล้องถูกแอปอื่นใช้อยู่ — ปิดแอปนั้นแล้วลองใหม่'
        : 'เปิดกล้องไม่ได้: ' + (e && e.message || e), 'err');
    });
  }

  /** Pack lines + loose + total — shared by Counter and Checker */
  function packEditor(d, onChange, fixedItem) {
    var scan = h('input', { class: 'input scan', id: 'scan', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false',
      inputmode: S.kbd ? 'text' : 'none', placeholder: 'รอสแกน… (Enter อัตโนมัติ)', 'aria-label': 'สแกน QR ฉลาก',
      onKeydown: function (e) {
        if (e.key === 'Enter' || e.keyCode === 13) {
          e.preventDefault();
          var v = scan.value; scan.value = '';
          if (v.trim()) handleScan(v, d, onChange, fixedItem, 'SCAN');
        }
      } });
    var known = d.item && itemMap[normalizeCode(d.item)];
    var canPick = !fixedItem && !d.lines.length;
    var packIn = h('input', { class: 'input num', id: 'addpack', type: 'number', inputmode: 'numeric', min: '1', placeholder: 'Qty/กล่อง', 'aria-label': 'Qty ต่อกล่อง' });
    var boxIn = h('input', { class: 'input num', id: 'addbox', type: 'number', inputmode: 'numeric', min: '1', step: '1', value: '1', 'aria-label': 'จำนวนกล่อง' });
    var chips = d.item ? knownPacks(d) : [];
    var camStatus = function () {
      return d.item ? d.item + ' · TOTAL ' + fmt(draftTotal(d)) + ' ' + (d.uom || 'PCS') + ' — เล็งฉลากกล่องถัดไป' : 'เล็งกล้องที่ QR บนฉลาก';
    };
    var startCam = function () {
      openCamera(function (text) {
        var before = draftTotal(d);
        handleScan(text, d, onChange, fixedItem, 'CAMERA');
        if (d.err) return { ok: false, error: d.err };
        return { ok: true, text: (draftTotal(d) > before ? '+1 กล่อง · ' : '') + camStatus() };
      }, camStatus);
    };

    return [
      h('div', { class: 'stack' },
        h('label', { class: 'lbl', for: 'scan', text: 'สแกน QR ฉลาก' }),
        h('div', { class: 'row' }, h('div', { class: 'grow' }, scan),
          h('button', { class: 'btn sm outline', type: 'button', text: 'กล้อง', 'aria-label': 'สแกนด้วยกล้อง', onClick: startCam }),
          h('button', { class: 'btn sm', type: 'button', 'aria-pressed': S.kbd ? 'true' : 'false',
            text: S.kbd ? 'ซ่อนแป้น' : 'พิมพ์', onClick: function () { S.kbd = !S.kbd; render(); } })),
        d.err ? h('div', { class: 'err', role: 'alert', text: d.err }) : null,
        d.info ? h('div', { class: 'meta', style: 'color:var(--ok)', text: d.info }) : null,
        h('div', { class: 'meta' }, 'ล่าสุด: ', mono(d.lastScan || '—'))),

      IS.open && canPick ? itemPicker(d, onChange) : h('div', { class: 'card stack' },
        d.item ? h('div', { class: 'row' }, h('span', { class: 'm', style: 'font-size:17px;font-weight:600', text: d.item }),
          h('span', { class: 'meta', text: 'UOM ' + (d.uom || 'PCS') }), h('span', { class: 'grow' }),
          d.itemSource === 'SEARCH' ? badge('เลือกจากรายการ', 'warn') : null,
          known ? null : badge('ไม่อยู่ใน Master', 'warn'))
          : h('div', { class: 'meta', text: 'ยังไม่มี Item — สแกนฉลากกล่องแรก หรือค้นหาจากรายการ' }),
        d.item && known ? h('div', { class: 'meta', text: descFor(d.item) }) : null,
        h('div', { class: 'row', style: 'flex-wrap:wrap' },
          h('span', { class: 'grow' }, badge('Blind Count · ไม่แสดงยอดระบบ', 'info')),
          canPick ? h('button', { class: 'btn sm', type: 'button', text: d.item ? 'เปลี่ยน Item' : 'ค้นหา Item', onClick: function () { IS.open = true; IS.q = ''; render(); setTimeout(function () { var el = document.getElementById('itemq'); if (el) el.focus(); }, 30); } }) : null)),

      h('div', { class: 'packs' },
        h('div', { class: 'ph lbl' }, h('span', { class: 'r', text: 'PACK' }), h('span', { style: 'text-align:center', text: 'จำนวนกล่อง' }), h('span', { class: 'r', text: 'ยอดย่อย' })),
        d.lines.map(function (l, i) {
          var manual = (l.src || []).indexOf('MANUAL') >= 0;
          return h('div', { class: 'pr' },
            mono(fmt(l.pack), 'r'),
            h('div', { class: 'stepper' },
              h('button', { class: 'btn icon', type: 'button', 'aria-label': 'ลด 1 กล่อง Pack ' + l.pack, text: '−', onClick: function () {
                l.boxes -= 1; if (l.boxes <= 0) d.lines.splice(i, 1); d.err = ''; onChange();
              } }),
              h('span', { class: 'n', text: l.boxes }),
              h('button', { class: 'btn icon', type: 'button', 'aria-label': 'เพิ่ม 1 กล่อง Pack ' + l.pack, text: '+', onClick: function () { l.boxes += 1; d.err = ''; onChange(); } })),
            mono(fmt(l.pack * l.boxes), 'r'),
            (l.lots.length || manual) ? h('div', { class: 'lots' },
              manual ? h('span', { style: 'color:var(--warn);font-weight:500', text: 'ใส่เอง ' }) : null,
              l.lots.length ? h('span', { class: 'm', text: 'Lot ' + l.lots.slice(0, 6).join(', ') + (l.lots.length > 6 ? ' +' + (l.lots.length - 6) : '') }) : null) : null);
        }),
        !d.lines.length ? h('div', { class: 'pr', style: 'display:block;text-align:center;color:var(--ink-2);font-size:13px', text: 'ยังไม่มี Pack' }) : null,
        h('div', { class: 'foot stack' },
          h('div', { class: 'meta', text: 'สแกน Pack เดิมซ้ำ = +1 กล่อง · Pack ใหม่ = เพิ่มบรรทัด' }),
          d.item ? h('div', { class: 'stack', style: 'border-top:1px solid var(--line);padding-top:8px;margin-top:4px' },
            h('div', { class: 'lbl', text: 'ใส่ PACK เอง (กล่องไม่มีฉลาก / อ่านไม่ได้)' }),
            chips.length ? h('div', { class: 'row', style: 'flex-wrap:wrap;gap:6px' }, h('span', { class: 'meta', text: 'Pack ที่เคยพบ:' }),
              chips.map(function (c) { return h('button', { class: 'btn sm', type: 'button', text: fmt(c), onClick: function () { packIn.value = String(c); boxIn.focus(); boxIn.select(); } }); })) : null,
            h('div', { class: 'row' },
              h('div', { class: 'grow' }, packIn), h('span', { class: 'meta', text: '×' }),
              h('div', { style: 'width:76px' }, boxIn), h('span', { class: 'meta', text: 'กล่อง' })),
            h('button', { class: 'btn sm', type: 'button', text: '+ เพิ่มลงรายการ', onClick: function () {
              var v = Number(packIn.value), b = Number(boxIn.value);
              if (!(v > 0)) { d.err = 'ใส่ Qty ต่อกล่องเป็นตัวเลขมากกว่า 0'; feedback('err'); return onChange(); }
              if (!(b >= 1) || Math.floor(b) !== b || b > 999) { d.err = 'จำนวนกล่องต้องเป็นจำนวนเต็ม 1–999'; feedback('err'); return onChange(); }
              if (chips.length && chips.indexOf(v) < 0 && !confirm('Pack ' + fmt(v) + ' ไม่ตรงกับ Pack ที่เคยพบ (' + chips.map(fmt).join(', ') + ')\nยืนยันว่าตรวจที่กล่องจริงแล้ว?')) return;
              d.err = applyScan(d, { item: d.item, pack: v, boxes: b, lot: '', raw: 'MANUAL', src: 'MANUAL' }, uomFor);
              d.lastScan = 'ใส่เอง ' + fmt(v) + ' × ' + b; d.info = ''; feedback(d.err ? 'err' : 'ok'); onChange();
            } })) : null)),

      h('div', { class: 'row', style: 'align-items:flex-end;gap:12px' },
        h('div', { class: 'stack grow' },
          h('label', { class: 'lbl', for: 'loose', text: 'เศษ (LOOSE) · ' + (d.uom || 'PCS') }),
          h('input', { class: 'input num', id: 'loose', type: 'number', inputmode: 'decimal', min: '0', value: String(d.loose || 0),
            onFocus: function (e) { e.target.select(); },
            onChange: function (e) {
              var v = Number(e.target.value);
              if (!(v >= 0)) { d.err = 'ยอดเศษต้องเป็นตัวเลขตั้งแต่ 0'; d.loose = 0; } else { d.loose = v; d.err = ''; }
              onChange();
            } })),
        h('div', { class: 'meta grow', style: 'padding-bottom:4px', text: 'กล่องที่เปิดแล้วหรือไม่เต็ม ให้นับเป็นชิ้น' })),

      h('div', { class: 'total' },
        h('div', { class: 'row', style: 'justify-content:space-between;align-items:baseline' },
          h('span', { class: 'lbl', style: 'color:var(--ink)', text: 'TOTAL ที่นับได้' }),
          h('span', null, h('span', { class: 'v', text: fmt(draftTotal(d)) }), ' ', h('span', { class: 'meta', text: d.uom || 'PCS' }))),
        h('div', { class: 'meta m r', text: draftFormula(d) }))
    ];
  }

  function viewCount() {
    var d = S.draft;
    var onChange = function () { saveDraft(); render(); };
    return h('div', null,
      topbar('บันทึกยอดนับ', [mono(S.ctx.locator), ' · ' + S.ctx.sessionId], function () { leaveCount(); }),
      h('div', { class: 'body' },
        !S.ctx.locked ? h('div', { class: 'meta', style: 'color:var(--warn)', text: 'Locator นี้ยังไม่ได้ล็อก (Offline) — ระบบจะตรวจตอนส่ง' }) : null,
        packEditor(d, onChange)),
      h('footer', { class: 'bar' },
        h('button', { class: 'btn', text: 'ล้าง', onClick: function () {
          if ((d.lines.length || d.loose) && !confirm('ล้างยอดนับของ Tag นี้?')) return;
          S.draft = newDraft(); S.draft.sessionId = S.ctx.sessionId; S.draft.locator = S.ctx.locator; S.draft.subinv = S.ctx.subinv;
          saveDraft(); render();
        } }),
        h('button', { class: 'btn primary wide', text: 'บันทึก Tag', onClick: saveTag })));
  }

  function saveTag() {
    var d = S.draft;
    IS.open = false; IS.q = '';
    if (!d.item) { d.err = 'ยังไม่มี Item — สแกนฉลากก่อนบันทึก'; feedback('err'); return render(); }
    if (!d.lines.length && !d.loose) { d.err = 'ยังไม่มียอดนับ — สแกนกล่องหรือใส่เศษก่อนบันทึก'; feedback('err'); return render(); }
    var tag = {
      clientTagId: d.clientTagId, counterId: S.auth.user.id, sessionId: S.ctx.sessionId, subinv: S.ctx.subinv, locator: S.ctx.locator,
      item: d.item, uom: d.uom || 'PCS', loose: Number(d.loose) || 0, total: draftTotal(d), countedAt: new Date().toISOString(),
      itemSource: d.itemSource || 'SCAN',
      lines: d.lines.map(function (l) { return { pack: l.pack, boxes: l.boxes, lots: l.lots.slice(), raw: l.raw, src: (l.src || ['SCAN']).slice() }; }),
      status: 'PENDING', message: '', tagNo: ''
    };
    tagPut(tag).then(function () {
      S.tags.push(tag);
      var total = tag.total, item = tag.item;
      S.draft = newDraft(); S.draft.sessionId = S.ctx.sessionId; S.draft.locator = S.ctx.locator; S.draft.subinv = S.ctx.subinv;
      saveDraft(); render();
      feedback('save');
      toast('บันทึก Tag แล้ว', item + ' · ' + fmt(total) + ' ' + tag.uom + ' · เก็บในเครื่อง รอส่ง');
      syncNow();
    }).catch(function (e) { toast('บันทึกในเครื่องไม่สำเร็จ', String(e && e.message || e), true); });
  }

  function leaveCount() {
    var d = S.draft;
    if (d.lines.length || d.loose) {
      if (!confirm('ยังไม่ได้บันทึก Tag ปัจจุบัน — ยอดจะถูกเก็บไว้เป็นร่างในเครื่อง กลับหน้าแรกหรือไม่?')) return;
    }
    var finish = confirm('ปิด Locator ' + S.ctx.locator + ' (นับครบแล้ว)?\nตกลง = ปิด Locator · ยกเลิก = กลับไปโดยยังไม่ปิด');
    if (finish) {
      S.releases.push({ userId: S.auth.user.id, sessionId: S.ctx.sessionId, locator: S.ctx.locator, done: true });
      kvSet('releases', S.releases);
      if (!d.lines.length && !d.loose) { S.draft = null; kvDel('draft'); }
      syncNow();
    }
    go('home');
    refreshStatus();
  }

  /* ───────── View: Queue ───────── */

  function viewQueue() {
    var mine = myTags();
    var pending = mine.filter(function (t) { return t.status === 'PENDING'; });
    var rejected = mine.filter(function (t) { return t.status === 'REJECTED'; });
    var synced = mine.filter(function (t) { return t.status === 'SYNCED'; })
      .sort(function (a, b) { return String(b.syncedAt).localeCompare(String(a.syncedAt)); });
    var tagRow = function (t, extra) {
      return h('div', { style: 'display:block' },
        h('div', { class: 'row' }, h('span', { class: 'm grow', style: 'font-weight:600', text: (t.tagNo || 'ร่าง') + ' · ' + t.item }),
          mono(fmt(t.total)), h('span', { class: 'meta', text: t.uom })),
        h('div', { class: 'meta' }, mono(t.locator), ' · ' + t.lines.length + ' Pack' + (t.loose ? ' + เศษ ' + fmt(t.loose) : '') + ' · ' + fmtTime(t.countedAt)),
        extra);
    };
    var others = S.tags.filter(function (t) { return t.status === 'PENDING' && t.counterId !== S.auth.user.id; }).length;

    return h('div', null,
      topbar('Tag ในเครื่อง', [S.ctx.sessionId || '', ' · ', mono(S.auth.user.id)], function () { go(S.draft && S.ctx.locator && S.auth.user.role !== 'CHECKER' ? 'count' : 'home'); }),
      h('div', { class: 'body' },
        h('div', { class: 'strip' },
          h('div', null, h('div', { class: 'lbl', text: 'รอส่ง' }), h('div', { class: 'v', style: 'color:var(--warn)', text: pending.length })),
          h('div', null, h('div', { class: 'lbl', text: 'ส่งแล้ว' }), h('div', { class: 'v', style: 'color:var(--ok)', text: synced.length })),
          h('div', null, h('div', { class: 'lbl', text: 'ต้องแก้' }), h('div', { class: 'v', style: 'color:var(--risk)', text: rejected.length }))),
        !S.online ? h('div', { class: 'notice warn' }, h('b', { style: 'color:var(--warn)', text: 'ไม่มีสัญญาณ Wi-Fi' }),
          h('div', { class: 'meta', style: 'color:var(--ink)', text: 'นับต่อได้ตามปกติ ข้อมูลเก็บในเครื่อง เมื่อถึงจุดที่มีสัญญาณระบบจะส่งให้อัตโนมัติ' }),
          h('div', { class: 'meta', text: 'ห้ามล้างข้อมูลเบราว์เซอร์ก่อนส่งครบ' })) : null,
        !tokenValid() ? h('div', { class: 'notice warn' }, h('b', { text: 'ต้อง Login ใหม่เพื่อส่งข้อมูล' }),
          h('button', { class: 'btn sm', text: 'Login', onClick: function () { go('login'); } })) : null,
        others ? h('div', { class: 'meta', text: 'มี ' + others + ' Tag ของผู้ใช้อื่นในเครื่องนี้ — จะส่งเมื่อผู้ใช้นั้น Login' }) : null,

        rejected.length ? h('section', { class: 'section' }, h('h2', { class: 'lbl', style: 'margin:0', text: 'ต้องแก้ไข (' + rejected.length + ')' }),
          h('div', { class: 'list' }, rejected.map(function (t) {
            return tagRow(t, [h('div', { class: 'err', text: t.message }),
              h('div', { class: 'row', style: 'margin-top:4px' },
                h('button', { class: 'btn sm', text: 'ส่งใหม่', onClick: function () { t.status = 'PENDING'; t.message = ''; tagPut(t).then(function () { render(); syncNow(); }); } }),
                h('button', { class: 'btn sm danger', text: 'ลบออกจากเครื่อง', onClick: function () {
                  if (!confirm('ลบ Tag ' + t.item + ' ยอด ' + fmt(t.total) + ' ออกจากเครื่อง? ข้อมูลนี้จะหายถาวร')) return;
                  tagDel(t.clientTagId).then(function () { S.tags.splice(S.tags.indexOf(t), 1); render(); });
                } }))]);
          }))) : null,

        h('section', { class: 'section' }, h('h2', { class: 'lbl', style: 'margin:0', text: 'รอส่ง (' + pending.length + ')' }),
          h('div', { class: 'list' }, pending.length ? pending.map(function (t) { return tagRow(t); }) : h('div', { class: 'empty', text: 'ไม่มี Tag รอส่ง' }))),

        synced.length ? h('section', { class: 'section' }, h('h2', { class: 'lbl', style: 'margin:0', text: 'ส่งแล้วล่าสุด' }),
          h('div', { class: 'list' }, synced.slice(0, 20).map(function (t) {
            return tagRow(t, t.message ? h('div', { class: 'meta', style: 'color:var(--warn)', text: 'Flag: ' + t.message }) : null);
          }))) : null,
        h('div', { class: 'meta', text: 'ทุก Tag มีรหัสเฉพาะ ส่งซ้ำได้โดยไม่บันทึกซ้ำ' })),
      h('footer', { class: 'bar' },
        h('button', { class: 'btn primary wide', disabled: !pending.length || S.syncing || !tokenValid(),
          text: S.syncing ? 'กำลังส่ง…' : 'ส่งข้อมูล ' + pending.length + ' Tag', onClick: function () { S.online = true; syncNow(); render(); } })));
  }

  /* ───────── View: Checker (blind recount) ───────── */

  function startChecker() {
    S.chk = { list: null, tag: null, draft: null, result: null, note: '', err: '' };
    go('checker');
    api('checkerList', { sessionId: S.ctx.sessionId, locator: S.ctx.locator })
      .then(function (list) { S.chk.list = list; })
      .catch(function (e) { S.chk.err = e.message; S.chk.list = []; })
      .then(render);
  }

  function viewChecker() {
    var c = S.chk;
    var back = function () { if (c.tag && !c.result) { if (!confirm('ยกเลิกการตรวจ Tag นี้?')) return; } if (c.tag) { c.tag = null; c.result = null; render(); } else go('home'); };
    var head = topbar('Checker ทวนยอด', [mono(S.ctx.locator), ' · ', mono(S.auth.user.id)], back);

    if (!c.tag) {
      return h('div', null, head, h('div', { class: 'body' },
        c.list == null ? h('div', { class: 'meta', text: 'กำลังโหลดรายการ Tag…' })
          : c.err ? h('div', { class: 'notice risk' }, h('b', { text: 'โหลดรายการไม่ได้' }), h('div', { class: 'meta', text: c.err + ' — การตรวจต้องมีสัญญาณ' }))
          : h('div', { class: 'list' }, c.list.length ? c.list.map(function (t) {
            return h('button', { type: 'button', onClick: function () {
              c.tag = t; c.result = null; c.note = '';
              c.draft = newDraft(); c.draft.item = t.item; c.draft.uom = t.uom; render();
            } }, h('span', { class: 'grow' }, h('span', { class: 'm', style: 'font-weight:600', text: t.tagNo }), h('br'),
                h('span', { class: 'meta' }, mono(t.item), ' · นับโดย ', mono(t.counterId))),
              t.status === 'RECOUNT' ? badge('Recount', 'risk') : badge('รอตรวจ', 'warn'));
          }) : h('div', { class: 'empty', text: 'ไม่มี Tag รอตรวจใน Locator นี้' })),
        h('div', { class: 'meta', text: 'Checker นับแบบ Blind ก่อน ระบบจะแสดงยอดของ Counter หลังส่งผลเท่านั้น' })));
    }

    if (c.result) {
      var r = c.result, ok = r.status === 'CHECKED';
      var rows = {};
      r.counterLines.forEach(function (l) { rows[l.pack] = rows[l.pack] || { a: 0, b: 0 }; rows[l.pack].a += l.boxes; });
      c.draft.lines.forEach(function (l) { rows[l.pack] = rows[l.pack] || { a: 0, b: 0 }; rows[l.pack].b += l.boxes; });
      var packs = Object.keys(rows).map(Number).sort(function (a, b) { return b - a; });
      var diffCell = function (x) { return h('td', { style: x ? 'color:var(--risk);font-weight:600' : 'color:var(--ok)', text: (x > 0 ? '+' : x < 0 ? '−' : '') + fmt(Math.abs(x)) }); };
      return h('div', null, head, h('div', { class: 'body' },
        h('div', { class: 'notice ' + (ok ? 'ok' : 'risk'), role: 'alert' },
          h('div', { class: 'row', style: 'justify-content:space-between' },
            h('b', { style: 'color:var(--' + (ok ? 'ok' : 'risk') + ')',
              text: r.round === 'RECOUNT' ? (ok ? 'Recount ยืนยันยอด' : 'Recount ยังไม่ตรง') : ok ? 'ยอดอยู่ในเกณฑ์ — ยืนยันแล้ว' : 'ส่วนต่างเกินเกณฑ์' }),
            mono(r.round === 'RECOUNT' && ok ? 'ยอดสุดท้าย ' + fmt(r.finalQty) : (r.variance > 0 ? '+' : '') + fmt(r.variance) + ' (' + r.variancePct + '%) vs Counter')),
          h('div', { class: 'meta', style: 'color:var(--ink)', text: resultText(r, ok) })),
        h('div', { class: 'card', style: 'padding:0;overflow-x:auto' }, h('table', { class: 'cmp' },
          h('thead', null, h('tr', null, h('th', { text: 'PACK' }), h('th', { text: 'COUNTER' }), h('th', { text: r.round === 'RECOUNT' ? 'RECOUNT' : 'CHECKER' }), h('th', { text: 'DIFF' }))),
          h('tbody', null,
            packs.map(function (p) {
              var x = (rows[p].b - rows[p].a) * p;
              return h('tr', { class: x ? 'diff' : null }, h('td', { text: fmt(p) }), h('td', { text: '×' + rows[p].a }), h('td', { text: '×' + rows[p].b }), diffCell(x));
            }),
            h('tr', { class: (Number(c.draft.loose) || 0) !== r.counterLoose ? 'diff' : null }, h('td', { style: 'font-family:var(--sans)', text: 'เศษ' }),
              h('td', { text: fmt(r.counterLoose) }), h('td', { text: fmt(c.draft.loose || 0) }), diffCell((Number(c.draft.loose) || 0) - r.counterLoose)),
            h('tr', null, h('td', { style: 'font-family:var(--sans)', text: 'Total' }), h('td', { text: fmt(r.counterTotal) }), h('td', { text: fmt(r.checkerTotal) }), diffCell(r.variance))))),
        h('button', { class: 'btn primary', text: 'ตรวจ Tag ถัดไป', onClick: startChecker })));
    }

    var d = c.draft;
    return h('div', null, head,
      h('div', { class: 'body' },
        h('div', { class: 'card' }, h('div', { class: 'row' }, h('span', { class: 'm grow', style: 'font-weight:600', text: c.tag.tagNo }), h('span', { class: 'meta', text: 'นับโดย ' + c.tag.counterId }))),
        packEditor(d, render, c.tag.item),
        h('div', { class: 'stack' }, h('label', { class: 'lbl', for: 'cnote', text: 'หมายเหตุ Checker' }),
          h('textarea', { class: 'input', id: 'cnote', rows: '2', maxlength: '300', onInput: function (e) { c.note = e.target.value; } }, c.note))),
      h('footer', { class: 'bar' },
        h('button', { class: 'btn primary wide', disabled: S.busy, text: S.busy ? 'กำลังส่ง…' : 'ส่งผลการตรวจ', onClick: function () {
          if (!d.lines.length && !d.loose) { d.err = 'ยังไม่มียอดนับ'; return render(); }
          S.busy = true; render();
          api('checkerSubmit', { tagNo: c.tag.tagNo, loose: Number(d.loose) || 0, note: c.note,
            lines: d.lines.map(function (l) { return { pack: l.pack, boxes: l.boxes, lots: l.lots.join(','), raw: l.raw, src: (l.src || ['SCAN']).join(',') }; }) })
            .then(function (res) { c.result = res; feedback(res.status === 'CHECKED' ? 'save' : 'err'); })
            .catch(function (e) { toast('ส่งผลตรวจไม่สำเร็จ', e.message + (e.code === 'OFFLINE' ? ' — ผลยังอยู่บนหน้าจอ ลองใหม่เมื่อมีสัญญาณ' : ''), true); })
            .then(function () { S.busy = false; render(); });
        } })));
  }

  function resultText(r, ok) {
    if (r.round === 'RECOUNT') {
      if (ok) return 'Recount ยืนยันยอด — ใช้ยอด' + (r.finalBasis === 'COUNTER' ? 'ของ Counter ' : 'จาก Recount (ตรงกับ Checker) ') + fmt(r.finalQty) + ' · Tag ' + r.tagNo + ' สถานะ CHECKED';
      return 'Recount ไม่ตรงกับทั้ง Counter และ Checker (' + fmt(r.firstCheckerTotal) + ') · Tag ยังเป็น RECOUNT — ให้หัวหน้าตรวจหน้างาน';
    }
    return ok ? 'Tag ' + r.tagNo + ' สถานะ CHECKED' : 'เกณฑ์ ±' + r.tolPct + '% · Tag ถูกตั้งเป็น RECOUNT ให้คนที่ 3 (ไม่ใช่ Counter/Checker นี้) นับซ้ำ';
  }

  /* ───────── Boot ───────── */

  function boot() {
    if ('serviceWorker' in navigator && location.protocol !== 'file:') {
      navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then(function (reg) { reg.update(); }).catch(function (e) { console.warn('SW', e); });
      // A new version took over: reload once, unless the user is in the middle of a count.
      // On a first install there was no controller, so nothing old is on screen: no reload.
      var hadController = !!navigator.serviceWorker.controller;
      navigator.serviceWorker.addEventListener('message', function (ev) {
        if (!ev.data || ev.data.type !== 'SW_UPDATED' || !hadController) return;
        var busy = S.view === 'count' && S.draft && (S.draft.lines.length || S.draft.loose);
        if (busy) toast('มีเวอร์ชันใหม่', 'บันทึก Tag ปัจจุบันแล้วปิด-เปิดแอปเพื่ออัปเดต');
        else location.reload();
      });
    }
    window.addEventListener('online', function () { api('ping').catch(function () {}); });
    window.addEventListener('offline', function () { setOnline(false); });
    setInterval(function () {
      if (!S.auth || !tokenValid()) return;
      if (myTags().some(function (t) { return t.status === 'PENDING'; }) || S.releases.length) syncNow();
      else if (!S.online) api('ping').catch(function () {});
    }, (CFG.SYNC_INTERVAL_SEC || 60) * 1000);

    Promise.all([kvGet('auth'), kvGet('master'), kvGet('ctx'), kvGet('releases'), tagAll(), kvGet('draft'), kvGet('fx')]).then(function (r) {
      S.auth = r[0] || null; if (r[1]) setMaster(r[1]);
      if (r[6]) { FX.sound = r[6].sound !== false; FX.vibrate = r[6].vibrate !== false; }
      if (r[2]) { S.ctx = r[2]; S.ctx.search = ''; }
      S.releases = r[3] || []; S.tags = r[4];
      if (!S.auth || !S.auth.token || !S.master) return go('login');
      go('home');
      api('ping').then(function () { refreshStatus(); syncNow(); }).catch(function () {});
    }).catch(function (e) {
      document.getElementById('app').replaceChildren(h('div', { class: 'body' }, h('div', { class: 'notice risk' },
        h('b', { text: 'เปิดฐานข้อมูลในเครื่องไม่ได้' }),
        h('div', { class: 'meta', text: 'เบราว์เซอร์อาจอยู่ในโหมดไม่ระบุตัวตน หรือพื้นที่เต็ม: ' + (e && e.message || e) }))));
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
})();
