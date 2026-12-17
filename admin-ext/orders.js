/* admin-ext/orders.js — tab «الطلبات» (perm: orders). Contract: api/README-EXT.md section 3. */
(function () {
  'use strict';
  if (!window.ADM) return;
  var ST = [
    ['new', 'جديد', 'w'], ['awaiting_payment', 'بانتظار الدفع', 'gold'], ['paid', 'مدفوع', 'g'],
    ['delivered', 'تم التسليم', 'g'], ['cancelled', 'ملغي', 'n']
  ];
  var NEXT = { new: ['awaiting_payment', 'cancelled'], awaiting_payment: ['paid', 'new', 'cancelled'], paid: ['delivered', 'cancelled'], delivered: [], cancelled: ['new'] };
  var STEP = { awaiting_payment: 'بانتظار الدفع', paid: 'تم الدفع', delivered: 'تم التسليم', new: 'إرجاع إلى «جديد»', cancelled: 'إلغاء الطلب' };
  var KINDS = { student: 'طالب', teacher: 'معلم', parent: 'ولي أمر', other: 'آخر' };
  var S = { status: 'new', q: '', orders: [], counts: null, total: 0, files: null, seq: 0, tm: 0 };
  var stLabel = function (k) { var r = ST.filter(function (x) { return x[0] === k; })[0]; return r ? r[1] : k; };
  var stCls = function (k) { var r = ST.filter(function (x) { return x[0] === k; })[0]; return r ? r[2] : 'n'; };
  var waLink = function (o) { return 'https://wa.me/' + encodeURIComponent(o.phone) + '?text=' + encodeURIComponent('بخصوص طلبك رقم ' + o.id); };
  var money = function (n) { return ar(n) + ' ر.س'; };

  var css = document.createElement('style');
  css.textContent =
    '.o-top{display:flex;gap:8px;align-items:center;margin-bottom:10px}.o-top .fld{flex:1;min-width:0}' +
    '.o-chips{display:flex;gap:6px;overflow-x:auto;padding:2px 0 10px;margin:0 -2px;-webkit-overflow-scrolling:touch}' +
    '.o-chips .chipb{flex:none;display:inline-flex;gap:6px;align-items:center;white-space:nowrap}' +
    '.o-chips .chipb[aria-pressed=true]{background:var(--g);border-color:var(--g);color:#fff}' +
    '.o-chips .chipb b{font-size:15px;background:var(--gl);color:var(--ink);border-radius:99px;min-width:24px;padding:0 6px;text-align:center}' +
    '.o-chips .chipb[aria-pressed=true] b{background:#fff;color:var(--g)}' +
    '.o-card{padding:0;overflow:hidden}.o-main{display:block;width:100%;text-align:start;background:none;border:0;padding:14px 16px 8px;color:inherit}' +
    '.o-main:focus-visible{outline-offset:-3px}.o-id{font-family:var(--num);direction:ltr;unicode-bidi:embed;font-weight:700;color:var(--g);font-size:16px}' +
    '.o-need{margin:6px 0 2px;overflow-wrap:anywhere;line-height:1.5}' +
    '.o-foot{display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:2px 16px 12px}' +
    '.o-kv{display:grid;grid-template-columns:auto 1fr;gap:6px 12px;margin:10px 0;font-size:17px}.o-kv dt{color:var(--mu)}.o-kv dd{margin:0;overflow-wrap:anywhere}' +
    '.o-sec{border-top:1.5px solid var(--ln);margin-top:14px;padding-top:4px}' +
    '.o-sec h4{font-size:17px;color:var(--g);margin:8px 0 0}';
  document.head.appendChild(css);

  function fileOptions(sel, withBlank) {
    var f = S.files || [];
    return '<option value="">' + (withBlank || '— بدون ملف —') + '</option>' + f.map(function (x) {
      return '<option value="' + esc(x.id) + '"' + (sel === x.id ? ' selected' : '') + '>' + esc(x.title) + (x.kind === 'paid' ? '' : ' (مجاني)') + '</option>';
    }).join('');
  }
  async function loadFiles() {
    if (S.files) return S.files;
    var j = await api('/api/admin/rf/files');
    S.files = j.ok ? (j.files || []).filter(function (f) { return f.active; }) : null;
    return S.files;
  }

  function shell() {
    $('#pane').innerHTML =
      '<div class="o-top"><input class="fld" id="oq" type="search" placeholder="بحث: رقم الطلب أو الاسم أو الجوال" value="' + esc(S.q) + '" aria-label="بحث في الطلبات">' +
      '<button class="btn s" id="onew" type="button">+ طلب جديد</button></div>' +
      '<div class="o-chips" id="ochips" role="group" aria-label="الحالة"></div><div id="olist"></div>';
    chips();
    $('#olist').onclick = function (e) { var b = e.target.closest('[data-open]'); if (!b) return; var o = S.orders.filter(function (x) { return x.id === b.dataset.open; })[0]; if (o) detail(o); };
    $('#onew').onclick = newForm;
    $('#oq').oninput = function (e) { S.q = e.target.value.trim(); clearTimeout(S.tm); S.tm = setTimeout(function () { fetchList(true); }, 300); };
    $('#ochips').onclick = function (e) {
      var b = e.target.closest('[data-st]'); if (!b) return;
      S.status = b.dataset.st; chips(); fetchList(true);
    };
  }
  function chips() {
    var el = $('#ochips'); if (!el) return;
    var c = S.counts || {}, all = 0;
    ST.forEach(function (x) { all += c[x[0]] || 0; });
    el.innerHTML = [['', 'الكل', all]].concat(ST.map(function (x) { return [x[0], x[1], c[x[0]] || 0]; })).map(function (x) {
      return '<button class="chipb" type="button" data-st="' + x[0] + '" aria-pressed="' + (S.status === x[0]) + '">' + esc(x[1]) + '<b>' + ar(x[2]) + '</b></button>';
    }).join('');
  }

  function card(o) {
    var who = o.name ? esc(o.name) : '<span class="meta">بدون اسم</span>';
    var what = o.file_title ? '<b>' + esc(o.file_title) + '</b>' + (o.need && o.need !== o.file_title ? ' — ' + esc(o.need) : '') : esc(o.need || '');
    var sub = [o.grade, o.track].filter(Boolean).map(esc).join(' · ');
    return '<article class="card o-card fade">' +
      '<button class="o-main" type="button" data-open="' + esc(o.id) + '" aria-label="تفاصيل الطلب ' + esc(o.id) + '">' +
      '<div class="who"><div><span class="o-id">' + esc(o.id) + '</span><br><b>' + who + '</b></div><span class="tag ' + stCls(o.status) + '">' + esc(stLabel(o.status)) + '</span></div>' +
      '<div class="o-need">' + what + '</div>' + (sub ? '<div class="meta">' + sub + '</div>' : '') +
      '<div class="meta">' + esc(KINDS[o.kind] || '') + ' · ' + esc(tfmt(o.created_at)) + (o.amount != null ? ' · ' + money(o.amount) : '') + '</div></button>' +
      '<div class="o-foot">' + (o.phone
        ? '<span class="ph">+' + esc(o.phone) + '</span><a class="btn o s" target="_blank" rel="noopener" href="' + esc(waLink(o)) + '">' + ic('wa') + 'واتساب</a>'
        : '<span class="meta">بدون رقم جوال</span>') + '</div></article>';
  }
  function drawList(err) {
    var el = $('#olist'); if (!el) return;
    if (err) { el.innerHTML = '<p class="empty">' + esc(err) + '<br><button class="btn o s" id="oretry" type="button" style="margin-top:10px">إعادة المحاولة</button></p>'; $('#oretry').onclick = function () { fetchList(true); }; return; }
    if (!S.orders.length) {
      el.innerHTML = '<p class="empty">' + (S.q ? 'لا توجد طلبات مطابقة للبحث.' : S.status ? 'لا توجد طلبات «' + esc(stLabel(S.status)) + '».' : 'لا توجد طلبات بعد. ستظهر هنا طلبات الموقع تلقائياً.') + '</p>';
      return;
    }
    el.innerHTML = S.orders.map(card).join('') + (S.total > S.orders.length ? '<p class="meta" style="text-align:center">يظهر ' + ar(S.orders.length) + ' من ' + ar(S.total) + ' — استخدم البحث.</p>' : '');
  }
  async function fetchList(quiet) {
    var my = ++S.seq;
    if (quiet && $('#olist')) $('#olist').innerHTML = '<p class="empty">جارٍ التحميل…</p>';
    var p = '/api/admin/rf/orders?limit=200' + (S.status ? '&status=' + S.status : '') + (S.q ? '&q=' + encodeURIComponent(S.q) : '');
    var j = await api(p);
    if (my !== S.seq || !$('#olist')) return;
    if (!j.ok) { drawList(j.error || 'تعذّر تحميل الطلبات.'); return; }
    S.orders = j.orders || []; S.counts = j.counts || S.counts; S.total = j.total || S.orders.length;
    chips(); drawList();
  }
  async function view() {
    $('#pane').innerHTML = '<p class="empty">جارٍ التحميل…</p>';
    shell();
    loadFiles();
    await fetchList(true);
  }

  /* ---------- detail modal ---------- */
  async function detail(o) {
    await loadFiles();
    var next = NEXT[o.status] || [];
    var steps = next.map(function (s) {
      return '<button class="btn s ' + (s === 'cancelled' ? 'dng' : 'o') + '" type="button" data-to="' + s + '">' + esc(STEP[s]) + '</button>';
    }).join('');
    var open = o.status !== 'delivered' && o.status !== 'cancelled';
    openModal(
      '<h3>طلب <span class="o-id">' + esc(o.id) + '</span></h3>' +
      '<p style="margin-top:4px"><span class="tag ' + stCls(o.status) + '">' + esc(stLabel(o.status)) + '</span></p>' +
      '<dl class="o-kv"><dt>الاسم</dt><dd>' + (o.name ? esc(o.name) : '—') + '</dd>' +
      '<dt>الجوال</dt><dd>' + (o.phone ? '<span class="ph">+' + esc(o.phone) + '</span> <a class="btn o s" target="_blank" rel="noopener" href="' + esc(waLink(o)) + '">' + ic('wa') + 'واتساب</a>' : '—') + '</dd>' +
      '<dt>الصفة</dt><dd>' + esc(KINDS[o.kind] || '—') + '</dd>' +
      (o.stage ? '<dt>المرحلة</dt><dd>' + esc(o.stage) + '</dd>' : '') +
      (o.grade ? '<dt>الصف</dt><dd>' + esc(o.grade) + '</dd>' : '') +
      (o.track ? '<dt>المسار</dt><dd>' + esc(o.track) + '</dd>' : '') +
      '<dt>الطلب</dt><dd>' + esc(o.need || '—') + '</dd>' +
      '<dt>وقت الطلب</dt><dd>' + esc(tfmt(o.created_at)) + '</dd>' +
      (o.user_name ? '<dt>حساب المعلم</dt><dd>' + esc(o.user_name) + '</dd>' : '') +
      (o.handled_by ? '<dt>آخر معالجة</dt><dd>' + esc(String(o.handled_by).replace(/^staff:/, '')) + '</dd>' : '') + '</dl>' +
      (open ? '<div class="act"><button class="btn gold" type="button" id="opay" style="flex:1 1 100%">تأكيد الدفع والتسليم</button></div>' : '') +
      '<div class="o-sec"><h4>الحالة</h4>' + (steps ? '<div class="act" style="margin-top:8px">' + steps + '</div>' : '<p class="meta">لا تغييرات ممكنة على هذه الحالة.</p>') + '</div>' +
      '<div class="o-sec"><h4>ربط بملف وسعر</h4>' +
      '<label class="l" for="ofile">الملف</label><select class="fld" id="ofile">' + fileOptions(o.file_id) + '</select>' +
      '<label class="l" for="oamt">المبلغ (ر.س)</label><input class="fld ltr" id="oamt" inputmode="numeric" value="' + (o.amount != null ? esc(o.amount) : '') + '" placeholder="اختياري">' +
      '<label class="l" for="onote">ملاحظة</label><textarea class="fld" id="onote" maxlength="300">' + esc(o.note || '') + '</textarea>' +
      '<div class="er" id="oer" role="alert"></div>' +
      '<div class="act"><button class="btn s" type="button" id="osave">حفظ</button><button class="btn o s" type="button" data-close>إغلاق</button></div></div>'
    );
    var m = $('#mdl');
    var vals = function () { var a = latin($('#oamt').value).replace(/\D/g, ''); return { file_id: $('#ofile').value || null, amount: a === '' ? null : Number(a), note: $('#onote').value.trim() }; };
    async function save(btn) {
      var v = vals(), er = $('#oer'); er.textContent = '';
      btn.disabled = true;
      var j = await api('/api/admin/rf/order/link', { method: 'POST', body: { id: o.id, file_id: v.file_id, amount: v.amount, note: v.note } });
      btn.disabled = false;
      if (!j.ok) { er.textContent = j.error || 'تعذّر الحفظ.'; return false; }
      o.file_id = v.file_id; o.amount = v.amount; o.note = v.note || null;
      var f = (S.files || []).filter(function (x) { return x.id === v.file_id; })[0]; o.file_title = f ? f.title : null;
      return true;
    }
    $('#osave').onclick = async function (e) { if (await save(e.currentTarget)) { toast('تم الحفظ ✔'); fetchList(false); } };
    var pay = $('#opay');
    if (pay) pay.onclick = async function () {
      var v = vals();
      if (typeof ADM.openSale !== 'function') { toast('شاشة البيع غير متاحة بعد. غيّر الحالة يدوياً.', true); return; }
      closeModal();
      ADM.openSale({ order_id: o.id, phone: o.phone || undefined, name: o.name || undefined, file_id: v.file_id || undefined, amount: v.amount != null ? v.amount : undefined, user_id: o.user_id || undefined });
    };
    m.querySelectorAll('[data-to]').forEach(function (b) {
      b.onclick = function () {
        var to = b.dataset.to;
        var go = async function () {
          b.disabled = true;
          var j = await api('/api/admin/rf/order/status', { method: 'POST', body: { id: o.id, status: to, note: $('#onote').value.trim() } });
          if (!j.ok) { b.disabled = false; $('#oer').textContent = j.error || 'تعذّر تغيير الحالة.'; return; }
          o.status = to; o.note = $('#onote').value.trim() || null; toast('تم: ' + stLabel(to) + ' ✔');
          fetchList(false); detail(o);
        };
        if (to === 'cancelled') arm(b, 'تأكيد الإلغاء؟', go); else go();
      };
    });
  }

  /* ---------- new order (typed from a WhatsApp chat) ---------- */
  async function newForm() {
    await loadFiles();
    openModal(
      '<h3>طلب جديد</h3><p class="meta">لطلب وصلك على واتساب وتريد تسجيله.</p>' +
      '<label class="l" for="nn">الاسم</label><input class="fld" id="nn" maxlength="80" autocomplete="off">' +
      '<label class="l" for="np">الجوال (مع مفتاح الدولة)</label><input class="fld ltr" id="np" inputmode="tel" placeholder="+20 10 1234 5678" autocomplete="off">' +
      '<label class="l" for="nk">الصفة</label><select class="fld" id="nk"><option value="teacher">معلم</option><option value="student">طالب</option><option value="parent">ولي أمر</option><option value="other">آخر</option></select>' +
      '<label class="l" for="ng">الصف (اختياري)</label><input class="fld" id="ng" maxlength="40">' +
      '<label class="l" for="nd">المطلوب</label><textarea class="fld" id="nd" maxlength="300" placeholder="مثال: ملف جرامر للصف الثالث الإعدادي"></textarea>' +
      '<label class="l" for="nf">ملف (اختياري)</label><select class="fld" id="nf">' + fileOptions('') + '</select>' +
      '<label class="l" for="na">المبلغ (ر.س، اختياري)</label><input class="fld ltr" id="na" inputmode="numeric">' +
      '<div class="er" id="ner" role="alert"></div>' +
      '<div class="act"><button class="btn" type="button" id="nsave">تسجيل الطلب</button><button class="btn o" type="button" data-close>إلغاء</button></div>'
    );
    $('#nsave').onclick = async function (e) {
      var b = e.currentTarget, er = $('#ner'); er.textContent = '';
      var ph = latin($('#np').value).replace(/[\s\-()]/g, '');
      if (/^01\d{9}$/.test(ph)) ph = '+20' + ph.slice(1);
      else if (/^00/.test(ph)) ph = '+' + ph.slice(2);
      var am = latin($('#na').value).replace(/\D/g, '');
      var body = { name: $('#nn').value.trim(), phone: ph, kind: $('#nk').value, grade: $('#ng').value.trim(), need: $('#nd').value.trim(), file_id: $('#nf').value || undefined, amount: am === '' ? undefined : Number(am) };
      if (!body.need && !body.file_id) { er.textContent = 'اكتب المطلوب أو اختر ملفاً.'; return; }
      b.disabled = true;
      var j = await api('/api/admin/rf/order/create', { method: 'POST', body: body });
      b.disabled = false;
      if (!j.ok) { er.textContent = j.error || 'تعذّر تسجيل الطلب.'; return; }
      closeModal(); toast('تم تسجيل الطلب ' + j.order_id + ' ✔'); S.status = 'new'; S.q = ''; shell(); fetchList(true);
    };
  }

  ADM.addTab({ id: 'orders', label: 'الطلبات', perm: 'orders', view: view });
})();
