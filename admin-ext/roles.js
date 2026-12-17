/* admin-ext/roles.js — staff login, permission-aware tabs, «الفريق» tab (owner only). Agent D.
   Works only through the page's globals + ADM hooks; the server (ext-roles.js) is the real gatekeeper. */
(function () {
  'use strict';
  var BUILTIN = { sum: 'stats', files: 'files', teach: 'teachers', grant: 'grant' };
  var STAFF_TAB_ORDER = ['orders', 'teach', 'grant', 'files'];
  var staffMode = false, ROLE = 'owner';
  var rs = function (k, v) { try { if (v == null) sessionStorage.removeItem(k); else sessionStorage.setItem(k, v); } catch (e) {} };
  var rg = function (k) { try { return sessionStorage.getItem(k); } catch (e) { return null; } };

  /* ---------- styles (page palette only) ---------- */
  var st = document.createElement('style');
  st.textContent = '.stfsw{margin-top:14px;text-align:center}.stfsw button{background:none;border:0;color:var(--g);font-weight:700;font-size:16px;text-decoration:underline;min-height:40px;padding:0 10px}' +
    '#whoT{white-space:nowrap}.tmrow{display:flex;justify-content:space-between;gap:8px;align-items:flex-start;flex-wrap:wrap}.tmrow b{font-size:20px;color:var(--g);overflow-wrap:anywhere}' +
    '@media(max-width:560px){#whoT{display:none}}';
  document.head.appendChild(st);

  /* ---------- 1) staff login form ---------- */
  var lg = document.getElementById('lg');
  var setMode = function () {};
  if (lg) {
    var h1 = lg.querySelector('h1'), hint = lg.querySelector('p.meta'), pinL = lg.querySelector('label[for=pin]'), pin = document.getElementById('pin');
    var txt0 = { h: h1 && h1.textContent, m: hint && hint.textContent, l: pinL && pinL.textContent };
    var nameW = document.createElement('div');
    nameW.hidden = true;
    nameW.innerHTML = '<label class="l" for="stfN">اسم المشرف</label><input class="fld" id="stfN" type="text" autocomplete="username" maxlength="40">';
    if (pinL) lg.insertBefore(nameW, pinL);
    var sw = document.createElement('div');
    sw.className = 'stfsw';
    sw.innerHTML = '<button type="button" id="stfT">دخول كمشرف</button>';
    lg.appendChild(sw);
    setMode = function (on) {
      staffMode = on;
      nameW.hidden = !on;
      if (h1) h1.textContent = on ? 'دخول المشرفين' : txt0.h;
      if (hint) hint.textContent = on ? 'اكتب اسمك والرمز السري (٦ أرقام) الذي أرسله لك المسؤول.' : txt0.m;
      if (pinL) pinL.textContent = on ? 'الرمز السري' : txt0.l;
      if (pin) { pin.value = ''; pin.setAttribute('inputmode', on ? 'numeric' : ''); pin.setAttribute('autocomplete', on ? 'one-time-code' : 'current-password'); }
      var cw = document.getElementById('cdW'); if (cw && on) cw.hidden = true;
      document.getElementById('lgE').textContent = '';
      document.getElementById('stfT').textContent = on ? 'دخول كمالك' : 'دخول كمشرف';
      var f = document.getElementById(on ? 'stfN' : 'pin'); if (f) f.focus();
    };
    document.getElementById('stfT').onclick = function () { setMode(!staffMode); };
    // capture phase on document: runs before the page's own submit handler
    document.addEventListener('submit', async function (e) {
      if (!staffMode || e.target !== lg) return;
      e.preventDefault(); e.stopImmediatePropagation();
      var er = document.getElementById('lgE'), b = document.getElementById('lgB');
      er.textContent = '';
      var nm = document.getElementById('stfN').value.trim(), pn = latin(pin.value).replace(/\s/g, '');
      if (!nm) { er.textContent = 'اكتب اسمك.'; return; }
      if (!/^\d{6}$/.test(pn)) { er.textContent = 'الرمز السري ٦ أرقام.'; return; }
      b.disabled = true;
      var j = await api('/api/admin/login', { method: 'POST', auth: false, body: { name: nm, pin: pn } });
      b.disabled = false;
      if (!j.ok || !j.token) { er.textContent = j.error || 'تعذّر الدخول.'; return; }
      pin.value = ''; document.getElementById('stfN').value = '';
      TOK = j.token; SS.set('ae_adm', TOK); rs('ae_role', 'staff');
      applyRole('staff', j.perms, j.name);
      tab = firstAllowed();
      ADM.emit('login', j);
      setMode(false);
      show(true); go(tab);
    }, true);
  }

  /* ---------- 2) role handling ---------- */
  function mapBuiltins() {
    Object.keys(BUILTIN).forEach(function (t) {
      var b = document.querySelector('.pill[data-t="' + t + '"]');
      if (b && !b.dataset.perm) b.dataset.perm = BUILTIN[t];
    });
  }
  var origApply = ADM.applyPerms;
  ADM.applyPerms = function () {
    origApply.call(this);
    // deny-by-default for staff: a tab nobody tagged with a permission stays hidden
    if (this.role === 'staff') $$('.tabs .pill').forEach(function (b) { if (!b.dataset.perm) b.hidden = true; });
  };
  function applyRole(role, perms, name) {
    ROLE = role; ADM.role = role; ADM.perms = role === 'staff' ? (perms || []) : null; ADM.staffName = name || null;
    mapBuiltins(); ADM.applyPerms();
    var w = document.getElementById('whoT');
    if (role === 'staff') {
      if (!w) { w = document.createElement('span'); w.id = 'whoT'; w.className = 'tag gold'; var o = document.getElementById('out'); o.parentNode.insertBefore(w, o); }
      w.textContent = 'مشرف: ' + (name || ''); w.hidden = false;
    } else if (w) w.hidden = true;
  }
  function visiblePills() { return $$('.tabs .pill[data-t]').filter(function (b) { return !b.hidden; }); }
  function firstAllowed() {
    var ids = visiblePills().map(function (b) { return b.dataset.t; });
    for (var i = 0; i < STAFF_TAB_ORDER.length; i++) if (ids.indexOf(STAFF_TAB_ORDER[i]) >= 0) return STAFF_TAB_ORDER[i];
    return ids[0] || 'sum';
  }
  var inflight = null;
  function init() {
    if (!TOK) return;
    var tk = TOK;
    if (inflight === tk) return;
    inflight = tk;
    mapBuiltins();
    if (rg('ae_role') === 'staff') { ROLE = 'staff'; ADM.role = 'staff'; ADM.applyPerms(); }
    api('/api/admin/rf/whoami').then(function (j) {
      inflight = null;
      if (TOK !== tk) return;
      if (j && j.ok) { rs('ae_role', j.role === 'staff' ? 'staff' : null); applyRole(j.role === 'staff' ? 'staff' : 'owner', j.perms, j.name); }
      else if (j && j.status === 0) { /* offline: keep what we have */ }
      else applyRole('owner', null);
      var cur = document.querySelector('.pill[data-t="' + tab + '"]');
      if (cur && cur.hidden || (!cur && !ADM.views[tab] && ROLE === 'staff')) go(firstAllowed());
    });
  }
  ADM.on('ready', init);
  if (TOK && !document.getElementById('app').hidden) init(); // restore ran before this script was loaded

  // reset role UI on logout (also called by api() on 401)
  var origLogout = window.logout;
  if (typeof origLogout === 'function') {
    window.logout = function () {
      origLogout.apply(this, arguments);
      rs('ae_role', null); inflight = null;
      applyRole('owner', null);
      $$('.tabs .pill').forEach(function (b) { b.hidden = false; });
      if (staffMode) setMode(false);
    };
  }

  /* ---------- 3) «الفريق» tab (owner only) ---------- */
  var admins = [];

  async function view() {
    $('#pane').innerHTML = '<p class="empty">جارٍ التحميل…</p>';
    var j = await api('/api/admin/rf/admins');
    if (tab !== 'team') return;
    if (!j.ok) return errBox(j);
    admins = j.admins || [];
    $('#pane').innerHTML =
      '<form class="card" id="tmF"><h2>إضافة مشرف</h2>' +
      '<p class="meta">المشرف يدخل بالاسم ورمز سري من ٦ أرقام. يستطيع إدارة الطلبات ومنح الملفات ومتابعة المعلمين والملفات فقط، ولا يرى المبيعات أو التقارير أو الإعدادات.</p>' +
      '<label class="l" for="tmN">اسم المشرف</label><input class="fld" id="tmN" maxlength="40" autocomplete="off" required>' +
      '<div class="er" id="tmE" role="alert"></div><button class="btn" id="tmB" type="submit">إضافة مشرف</button></form>' +
      '<div class="row" style="justify-content:space-between;margin:6px 0 10px"><h2 style="font-size:21px;color:var(--g)">المشرفون (' + ar(admins.length) + ')</h2></div>' +
      '<div id="tmL">' + (admins.length ? admins.map(card).join('') : '<p class="empty">لا يوجد مشرفون بعد. أضف أول مشرف من الأعلى.</p>') + '</div>';
    $('#tmF').addEventListener('submit', create);
    $('#tmL').addEventListener('click', onAct);
  }
  function card(a) {
    var tags = a.active ? '<span class="tag g">نشط</span>' : '<span class="tag n">موقوف</span>';
    if (a.locked) tags += ' <span class="tag w">مقفل مؤقتاً</span>';
    return '<div class="card' + (a.active ? '' : ' hid') + '" data-aid="' + esc(a.id) + '"><div class="tmrow"><b>' + esc(a.name) + '</b><div>' + tags + '</div></div>' +
      '<div class="meta" style="margin-top:4px">آخر دخول: ' + (a.last_login ? tfmt(a.last_login) : 'لم يدخل بعد') + ' · أُضيف ' + (a.created_at ? dfmt(a.created_at) : '') + '</div>' +
      '<div class="act"><button class="btn o s" data-rs type="button">' + ic('key') + 'رقم سري جديد</button>' +
      '<button class="btn ' + (a.active ? 'dng' : 'o') + ' s" data-tg type="button">' + (a.active ? 'إيقاف' : 'تفعيل') + '</button></div></div>';
  }
  async function create(e) {
    e.preventDefault();
    var er = $('#tmE'), b = $('#tmB'), nm = $('#tmN').value.trim();
    er.textContent = '';
    if (nm.length < 2) { er.textContent = 'اكتب اسم المشرف.'; return; }
    b.disabled = true;
    var j = await api('/api/admin/rf/admin/create', { method: 'POST', body: { name: nm } });
    if (b.isConnected) b.disabled = false;
    if (!j.ok) { er.textContent = j.error || 'تعذّر الإضافة.'; return; }
    pinModal(j.name || nm, j.pin, true);
    if (tab === 'team') view();
  }
  async function onAct(e) {
    var c = e.target.closest('[data-aid]'); if (!c) return;
    var a = admins.find(function (x) { return String(x.id) === c.dataset.aid; }); if (!a) return;
    var bt = e.target.closest('[data-rs]');
    if (bt) return arm(bt, 'تأكيد رقم جديد؟', async function () {
      bt.disabled = true;
      var j = await api('/api/admin/rf/admin/reset', { method: 'POST', body: { id: a.id } });
      if (bt.isConnected) bt.disabled = false;
      if (!j.ok) return toast(j.error || 'تعذّر التنفيذ.', true);
      pinModal(j.name || a.name, j.pin, false);
      if (tab === 'team') view();
    });
    bt = e.target.closest('[data-tg]');
    if (bt) arm(bt, a.active ? 'تأكيد الإيقاف؟' : 'تأكيد التفعيل؟', async function () {
      bt.disabled = true;
      var j = await api('/api/admin/rf/admin/toggle', { method: 'POST', body: { id: a.id, active: !a.active } });
      if (bt.isConnected) bt.disabled = false;
      if (!j.ok) return toast(j.error || 'تعذّر التنفيذ.', true);
      toast(a.active ? 'تم إيقاف المشرف وإنهاء جلساته' : 'تم تفعيل المشرف');
      if (tab === 'team') view();
    });
  }
  function pinModal(name, pinv, isNew) {
    var msg = 'أهلاً ' + name + '، ' + (isNew ? 'تم إنشاء حسابك كمشرف' : 'تم تغيير رمزك السري') + ' في لوحة أنجلومانيا:\nالرابط: ' + location.origin + '/admin-room.html\nاضغط «دخول كمشرف» ثم اكتب:\nالاسم: ' + name + '\nالرمز السري: ' + pinv;
    openModal('<h3>' + (isNew ? 'تمت إضافة ' : 'رقم سري جديد لـ') + esc(name) + '</h3>' +
      '<div class="warn" data-sticky style="margin-top:10px"><b>يظهر هذا الرقم مرة واحدة فقط</b> ولا نحتفظ به. انسخه الآن وأرسله للمشرف قبل إغلاق النافذة.</div>' +
      '<div class="pinbig" id="tmP" aria-label="الرمز السري">' + esc(pinv) + '</div>' +
      '<div class="row" style="justify-content:center"><button class="btn gold" id="tmCp" type="button" autofocus>' + ic('copy') + 'نسخ الرقم</button></div>' +
      '<label class="l" for="tmW">رسالة واتساب جاهزة (يمكنك تعديلها)</label><textarea class="fld" id="tmW" rows="7">' + esc(msg) + '</textarea>' +
      '<div class="act"><button class="btn" id="tmCm" type="button">' + ic('copy') + 'نسخ الرسالة</button><a class="btn o" id="tmWl" target="_blank" rel="noopener" href="https://wa.me/?text=' + encodeURIComponent(msg) + '">' + ic('wa') + 'فتح واتساب</a><button class="btn o" data-close type="button" style="margin-inline-start:auto">إغلاق</button></div>',
      function () { var e = $('#tmP'); if (e) e.textContent = ''; var w = $('#tmW'); if (w) w.value = ''; });
    $('#tmCp').onclick = function (ev) { copyText(pinv, ev.currentTarget); };
    $('#tmCm').onclick = function (ev) { copyText($('#tmW').value, ev.currentTarget); };
    $('#tmW').addEventListener('input', function () { $('#tmWl').href = 'https://wa.me/?text=' + encodeURIComponent($('#tmW').value); });
  }
  ADM.addTab({ id: 'team', label: 'الفريق', perm: 'team', view: view });
  mapBuiltins();
})();
