/* admin-ext/store.js — tab «المتجر»: pending orders → payment message → one-tap confirm & deliver; catalog codes/prices/bundles; coupons; payment settings.
   Backend: api/src/ext-store.js. Staff (perm orders) see only the first section; the rest is owner only. */
(function () {
  'use strict';
  if (!window.ADM) return;
  var S = { sec: 'pend', orders: [], late: {}, cat: null, set: null, gws: [] };
  var METHODS = [['bank', 'تحويل بنكي'], ['stc_pay', 'STC Pay'], ['salla', 'سلة'], ['cash', 'نقداً'], ['other', 'أخرى']];
  var owner = function () { return ADM.role === 'owner'; };
  var waLink = function (phone, text) { return 'https://wa.me/' + encodeURIComponent(String(phone || '').replace(/\D/g, '')) + '?text=' + encodeURIComponent(text || ''); };
  var css = document.createElement('style');
  css.textContent =
    '.s-seg{display:flex;gap:6px;overflow-x:auto;padding:2px 0 10px}.s-seg .chipb{flex:none;white-space:nowrap}.s-seg .chipb[aria-pressed=true]{background:var(--g);border-color:var(--g);color:#fff}' +
    '.s-row{display:grid;grid-template-columns:1fr auto;gap:8px;align-items:center}.s-in{display:flex;gap:8px;flex-wrap:wrap;margin-top:8px}.s-in .fld{flex:1;min-width:110px}' +
    '.s-msg{width:100%;min-height:170px;direction:rtl;line-height:1.6}.s-ck{display:flex;gap:8px;align-items:center;padding:6px 0;font-size:17px}.s-ck input{width:20px;height:20px}' +
    '.s-list{max-height:46vh;overflow:auto;border:1.5px solid var(--ln);border-radius:12px;padding:4px 10px;margin:8px 0}';
  document.head.appendChild(css);

  function seg() {
    var items = [['pend', 'طلبات بانتظار الدفع'], ['sl', 'أحداث سلة']];
    if (owner()) items.push(['rv', 'مراجعات كبسولة'], ['cat', 'الكتالوج والباقات'], ['cpn', 'أكواد الخصم'], ['set', 'إعدادات الدفع']);
    return '<div class="s-seg" id="sseg" role="group">' + items.map(function (x) { return '<button class="chipb" type="button" data-s="' + x[0] + '" aria-pressed="' + (S.sec === x[0]) + '">' + x[1] + '</button>'; }).join('') + '</div><div id="sbody"></div>';
  }
  async function view() {
    $('#pane').innerHTML = seg();
    $('#sseg').onclick = function (e) { var b = e.target.closest('[data-s]'); if (!b) return; S.sec = b.dataset.s; view(); };
    $('#sbody').innerHTML = '<p class="empty">جارٍ التحميل…</p>';
    if (S.sec === 'pend') return pend();
    if (S.sec === 'sl') return sla();
    if (S.sec === 'rv') return rvw();
    if (S.sec === 'cat') return cat();
    if (S.sec === 'cpn') return cpn();
    return sett();
  }

  /* ---------- pending orders ---------- */
  async function pend() {
    var r = await Promise.all([api('/api/admin/rf/orders?status=awaiting_payment&limit=100'), api('/api/admin/rf/orders?status=new&limit=100'), api('/api/admin/rf/store/pending?hours=24')]);
    if (!r[0].ok) { $('#sbody').innerHTML = '<p class="empty">' + esc(r[0].error || 'تعذّر التحميل.') + '</p>'; return; }
    S.orders = (r[0].orders || []).concat(r[1].ok ? r[1].orders || [] : []).sort(function (a, b) { return a.created_at - b.created_at; });
    S.late = {}; (r[2].ok ? r[2].orders || [] : []).forEach(function (o) { S.late[o.id] = o; });
    if (!S.orders.length) { $('#sbody').innerHTML = '<p class="empty">لا توجد طلبات بانتظار الدفع.</p>'; return; }
    $('#sbody').innerHTML = S.orders.map(function (o) {
      var late = S.late[o.id];
      return '<div class="card"><div class="s-row"><div><b>' + esc(o.id) + '</b> · ' + esc(o.name || 'بدون اسم') + '<div class="meta">' + esc(o.file_title || o.need || '') + (o.amount != null ? ' · ' + ar(o.amount) + ' ر.س' : '') + (late ? ' · <span class="tag w">متأخر ' + ar(late.age_h) + ' ساعة</span>' : '') + '</div></div></div>' +
        '<div class="s-in"><button class="btn o s" type="button" data-rep="' + esc(o.id) + '">رسالة الدفع</button><button class="btn s" type="button" data-cf="' + esc(o.id) + '">تأكيد الدفع وتسليم</button>' + (late ? '<button class="btn o s" type="button" data-rem="' + esc(o.id) + '">تذكير</button>' : '') + '</div></div>';
    }).join('');
    $('#sbody').onclick = function (e) {
      var b = e.target.closest('button'); if (!b) return;
      if (b.dataset.rep) reply(b.dataset.rep);
      else if (b.dataset.cf) confirmForm(b.dataset.cf);
      else if (b.dataset.rem) { var o = S.orders.filter(function (x) { return x.id === b.dataset.rem; })[0], l = S.late[b.dataset.rem]; showText('رسالة تذكير', l.text, o && o.phone); }
    };
  }
  function showText(title, text, phone) {
    openModal('<h3>' + esc(title) + '</h3><textarea class="fld s-msg" id="stxt" readonly>' + esc(text) + '</textarea><div class="act">' +
      (phone ? '<a class="btn" target="_blank" rel="noopener" href="' + esc(waLink(phone, text)) + '">فتح واتساب</a>' : '') +
      '<button class="btn o" type="button" id="scp">نسخ</button><button class="btn o" type="button" data-close>إغلاق</button></div>');
    $('#scp').onclick = function (e) { copyText(text, e.currentTarget); };
  }
  async function reply(id) {
    var j = await api('/api/admin/rf/store/reply?order_id=' + encodeURIComponent(id));
    if (!j.ok) { toast(j.error || 'تعذّر إنشاء الرسالة.', true); return; }
    showText('رسالة الدفع للعميل', j.text, j.phone);
  }
  function confirmForm(id) {
    openModal('<h3>تأكيد دفع الطلب ' + esc(id) + '</h3><label class="l" for="sm">طريقة الدفع</label><select class="fld" id="sm">' +
      METHODS.map(function (m) { return '<option value="' + m[0] + '">' + m[1] + '</option>'; }).join('') + '</select>' +
      '<label class="l" for="sr">رقم العملية أو ملاحظة (اختياري)</label><input class="fld ltr" id="sr" maxlength="80"><div class="er" id="ser" role="alert"></div>' +
      '<p class="meta">سيصل الملف إلى غرفة المعلم فوراً ويُسجَّل البيع بالسعر المعتمد للطلب.</p>' +
      '<div class="act"><button class="btn" type="button" id="sgo">تأكيد وتسليم</button><button class="btn o" type="button" data-close>إلغاء</button></div>');
    $('#sgo').onclick = async function (e) {
      var b = e.currentTarget; b.disabled = true; $('#ser').textContent = '';
      var j = await api('/api/admin/rf/store/confirm', { method: 'POST', body: { order_id: id, method: $('#sm').value, ref: $('#sr').value.trim() } });
      b.disabled = false;
      if (!j.ok) { $('#ser').textContent = j.error || 'تعذّر التأكيد.'; return; }
      closeModal(); toast('تم التسليم ✔'); showText('رسالة التسليم للعميل', j.text, j.phone); S.sec = 'pend';
      pend();
    };
  }

  /* ---------- Salla events ---------- */
  var SL_AR = { delivered: 'سُلِّم', held: 'معلّق', ignored: 'تم تجاهله', duplicate: 'مكرر', received: 'مستلم' };
  async function sla() {
    var j = await api('/api/admin/rf/store/salla');
    if (!j.ok) { $('#sbody').innerHTML = '<p class="empty">' + esc(j.error || 'تعذّر التحميل.') + '</p>'; return; }
    var head = j.configured ? '' : '<div class="card"><b>الربط غير مفعّل بعد.</b><p class="meta">أضف السرّ SALLA_WEBHOOK_SECRET في إعدادات الـWorker ثم أنشئ الويبهوك في سلة.</p></div>';
    $('#sbody').innerHTML = head + (j.events.length ? j.events.map(function (e) {
      var held = e.status === 'held';
      return '<div class="card"><div class="s-row"><div><b>' + esc(SL_AR[e.status] || e.status) + '</b> · طلب سلة ' + esc(e.salla_id || '؟') + '<div class="meta">' + esc(e.name || '') + (e.phone ? ' · +' + esc(e.phone) : '') + (e.amount != null ? ' · ' + ar(e.amount) + ' ر.س' : '') + ' · ' + esc(tfmt(e.ts)) + '</div>' + (e.reason ? '<div class="meta"><span class="tag w">' + esc(e.reason) + '</span></div>' : '') + (e.order_ids ? '<div class="meta">' + esc(e.order_ids) + '</div>' : '') + '</div>' + (held ? '<button class="btn s" type="button" data-rt="' + e.id + '">إعادة المحاولة</button>' : '') + '</div></div>';
    }).join('') : '<p class="empty">لم يصل أي حدث من سلة بعد.</p>');
    $('#sbody').onclick = async function (ev) {
      var b = ev.target.closest('[data-rt]'); if (!b) return; b.disabled = true;
      var r = await api('/api/admin/rf/store/salla/retry', { method: 'POST', body: { id: Number(b.dataset.rt) } });
      toast(r.ok ? 'تم التسليم ✔' : (r.reason || r.error || 'ما زال معلّقاً.'), !r.ok); sla();
    };
  }

  /* ---------- Kapsulat review slots (12 grades x 2 terms) ---------- */
  async function rvw() {
    var j = await api('/api/admin/rf/store/slots');
    if (!j.ok) { $('#sbody').innerHTML = '<p class="empty">' + esc(j.error || 'تعذّر التحميل.') + '</p>'; return; }
    var ready = j.slots.filter(function (x) { return x.ready; }).length;
    var opts = '<option value="">— اختر ملفاً مرفوعاً —</option>' + j.files.map(function (f) { return '<option value="' + f.id + '">' + esc(f.title) + '</option>'; }).join('');
    $('#sbody').innerHTML = '<div class="card"><b>جاهز للبيع: ' + ar(ready) + ' من ' + ar(j.slots.length) + '</b><p class="meta">لكل صف وفصل خانة ثابتة. ارفع ملف المراجعة من «ملفات» (نوع مدفوع)، ثم اربطه بخانته هنا وحدد السعر ورابط سلة.</p></div>' +
      j.slots.map(function (x) {
        var st = x.ready ? '<span class="tag">جاهز</span>' : x.file_id ? '<span class="tag w">ينقصه سعر</span>' : '<span class="tag n">بلا ملف</span>';
        return '<div class="card" data-slot="' + esc(x.code) + '"><div class="s-row"><div><b>' + esc(x.title_ar) + '</b><div class="meta ltr">' + esc(x.code) + ' · ' + esc(x.book) + '</div></div>' + st + '</div>' +
          '<div class="s-in">' + (x.file_id ? '<span class="meta">الملف مربوط ✓</span><button class="btn o s" type="button" data-un="' + esc(x.code) + '">فك الربط</button>' : '<select class="fld" data-sel>' + opts + '</select><button class="btn s" type="button" data-at="' + esc(x.code) + '">ربط</button>') + '</div>' +
          (x.file_id ? '<div class="s-in"><input class="fld ltr" data-pr placeholder="السعر ر.س" inputmode="numeric" value="' + (x.price == null ? '' : x.price) + '"><input class="fld ltr" data-sl placeholder="رابط سلة https://" value="' + esc(x.salla_url || '') + '"><button class="btn s" type="button" data-sv2="' + esc(x.code) + '" data-fid="' + x.file_id + '">حفظ</button></div>' : '') + '</div>';
      }).join('');
    $('#sbody').onclick = async function (e) {
      var b = e.target.closest('button'); if (!b) return; var card = b.closest('[data-slot]');
      if (b.dataset.at) { var v = card.querySelector('[data-sel]').value; if (!v) { toast('اختر الملف أولاً.', true); return; } var r = await api('/api/admin/rf/store/slot', { method: 'POST', body: { code: b.dataset.at, file_id: v } }); toast(r.ok ? 'تم الربط ✔' : (r.error || 'تعذّر.'), !r.ok); rvw(); }
      else if (b.dataset.un) { var r2 = await api('/api/admin/rf/store/slot', { method: 'POST', body: { code: b.dataset.un, file_id: null } }); toast(r2.ok ? 'تم فك الربط' : (r2.error || 'تعذّر.'), !r2.ok); rvw(); }
      else if (b.dataset.sv2) {
        var pr = latin(card.querySelector('[data-pr]').value).replace(/\D/g, ''), sl = card.querySelector('[data-sl]').value.trim();
        b.disabled = true;
        var a = await api('/api/admin/rf/file/price', { method: 'POST', body: { file_id: b.dataset.fid, price: pr === '' ? null : Number(pr) } });
        var c = a.ok ? await api('/api/admin/rf/store/slot', { method: 'POST', body: { code: b.dataset.sv2, salla_url: sl || null } }) : a;
        b.disabled = false; toast(c.ok ? 'تم الحفظ ✔' : (c.error || 'تعذّر.'), !c.ok); if (c.ok) rvw();
      }
    };
  }

  /* ---------- catalog + bundles ---------- */
  async function cat() {
    var j = await api('/api/admin/rf/store/catalog');
    if (!j.ok) { $('#sbody').innerHTML = '<p class="empty">' + esc(j.error || 'تعذّر التحميل.') + '</p>'; return; }
    S.cat = j;
    var paid = j.files.filter(function (f) { return f.kind === 'paid'; });
    $('#sbody').innerHTML = '<div class="card"><h3>الباقات</h3>' +
      (j.bundles.length ? j.bundles.map(function (b) { return '<div class="s-row" style="padding:6px 0"><span><b>' + esc(b.title) + '</b> · ' + (b.price == null ? 'بلا سعر' : ar(b.price) + ' ر.س') + ' · ' + ar(b.file_ids.length) + ' ملف' + (b.active ? '' : ' (متوقفة)') + '</span><span><button class="btn o s" type="button" data-be="' + b.id + '">تعديل</button></span></div>'; }).join('') : '<p class="empty">لا توجد باقات بعد.</p>') +
      '<button class="btn s" type="button" id="bnew">+ باقة جديدة</button></div>' +
      '<div class="card"><h3>رموز الملفات وأسعارها</h3><p class="meta">الرمز هو معرّف الملف في الموقع (مثل رمز الغلاف)، به يظهر السعر ويُربط الطلب بالملف تلقائياً.</p>' +
      paid.map(function (f) { return '<div class="s-row" style="padding:8px 0;border-top:1px solid var(--ln)"><div><b>' + esc(f.title) + '</b>' + (f.active ? '' : ' <span class="tag n">متوقف</span>') + '<div class="s-in"><input class="fld ltr" data-code="' + f.id + '" placeholder="الرمز" value="' + esc(f.code || '') + '" maxlength="64"><input class="fld ltr" data-price="' + f.id + '" placeholder="السعر ر.س" inputmode="numeric" value="' + (f.price == null ? '' : f.price) + '"></div></div><button class="btn s" type="button" data-sv="' + f.id + '">حفظ</button></div>'; }).join('') + '</div>';
    $('#bnew').onclick = function () { bundleForm(null); };
    $('#sbody').onclick = async function (e) {
      var b = e.target.closest('button'); if (!b) return;
      if (b.dataset.be) bundleForm(S.cat.bundles.filter(function (x) { return x.id === b.dataset.be; })[0]);
      if (b.dataset.sv) {
        var id = b.dataset.sv, code = $('[data-code="' + id + '"]').value.trim(), pr = latin($('[data-price="' + id + '"]').value).replace(/\D/g, '');
        b.disabled = true;
        var a = await api('/api/admin/rf/store/file-code', { method: 'POST', body: { file_id: id, code: code || null } });
        if (!a.ok) { b.disabled = false; toast(a.error || 'تعذّر حفظ الرمز.', true); return; }
        var p = await api('/api/admin/rf/file/price', { method: 'POST', body: { file_id: id, price: pr === '' ? null : Number(pr) } });
        b.disabled = false; toast(p.ok ? 'تم الحفظ ✔' : (p.error || 'تعذّر حفظ السعر.'), !p.ok);
      }
    };
  }
  function bundleForm(b) {
    var paid = S.cat.files.filter(function (f) { return f.kind === 'paid' && f.active; }), sel = b ? b.file_ids : [];
    openModal('<h3>' + (b ? 'تعديل الباقة' : 'باقة جديدة') + '</h3><label class="l" for="bt">الاسم</label><input class="fld" id="bt" maxlength="100" value="' + esc(b ? b.title : '') + '">' +
      '<label class="l" for="bp">سعر الباقة (ر.س)</label><input class="fld ltr" id="bp" inputmode="numeric" value="' + (b && b.price != null ? b.price : '') + '">' +
      '<div class="l">الملفات</div><div class="s-list">' + paid.map(function (f) { return '<label class="s-ck"><input type="checkbox" data-bf="' + f.id + '"' + (sel.indexOf(f.id) >= 0 ? ' checked' : '') + '>' + esc(f.title) + '</label>'; }).join('') + '</div>' +
      '<label class="s-ck"><input type="checkbox" id="ba"' + (!b || b.active ? ' checked' : '') + '>الباقة مفعّلة</label><div class="er" id="ber" role="alert"></div>' +
      '<div class="act"><button class="btn" type="button" id="bsv">حفظ</button>' + (b ? '<button class="btn dng" type="button" id="bdl">حذف</button>' : '') + '<button class="btn o" type="button" data-close>إلغاء</button></div>');
    $('#bsv').onclick = async function (e) {
      var x = e.currentTarget, ids = $$('[data-bf]').filter(function (c) { return c.checked; }).map(function (c) { return c.dataset.bf; }), pr = latin($('#bp').value).replace(/\D/g, '');
      x.disabled = true;
      var j = await api('/api/admin/rf/store/bundle', { method: 'POST', body: { id: b ? b.id : undefined, title: $('#bt').value.trim(), price: pr === '' ? null : Number(pr), file_ids: ids, active: $('#ba').checked } });
      x.disabled = false; if (!j.ok) { $('#ber').textContent = j.error || 'تعذّر الحفظ.'; return; }
      closeModal(); toast('تم الحفظ ✔'); cat();
    };
    if (b) $('#bdl').onclick = function (e) { arm(e.currentTarget, 'تأكيد الحذف؟', async function () { var j = await api('/api/admin/rf/store/bundle/delete', { method: 'POST', body: { id: b.id } }); closeModal(); toast(j.ok ? 'تم الحذف' : (j.error || 'تعذّر الحذف.'), !j.ok); cat(); }); };
  }

  /* ---------- coupons ---------- */
  async function cpn() {
    var j = await api('/api/admin/rf/store/catalog');
    if (!j.ok) { $('#sbody').innerHTML = '<p class="empty">' + esc(j.error || 'تعذّر التحميل.') + '</p>'; return; }
    $('#sbody').innerHTML = '<div class="card"><h3>كود جديد</h3><div class="s-in"><input class="fld ltr" id="cc" placeholder="HOSSAM10" maxlength="24"><select class="fld" id="ck"><option value="percent">نسبة %</option><option value="amount">مبلغ ر.س</option></select><input class="fld ltr" id="cv" placeholder="القيمة" inputmode="numeric"></div>' +
      '<div class="s-in"><input class="fld ltr" id="cm" placeholder="أقصى عدد استخدام (اختياري)" inputmode="numeric"><input class="fld ltr" id="cd" placeholder="صالح لعدد أيام (اختياري)" inputmode="numeric"><input class="fld" id="cn" placeholder="ملاحظة" maxlength="100"></div><div class="er" id="cer" role="alert"></div><button class="btn" type="button" id="cadd" style="margin-top:8px">إضافة الكود</button></div>' +
      '<div class="card"><h3>الأكواد</h3>' + (j.coupons.length ? j.coupons.map(function (c) {
        return '<div class="s-row" style="padding:6px 0;border-top:1px solid var(--ln)"><span><b class="ltr">' + esc(c.code) + '</b> · ' + (c.kind === 'percent' ? ar(c.value) + '٪' : ar(c.value) + ' ر.س') + ' · استُخدم ' + ar(c.used) + (c.max_uses != null ? ' من ' + ar(c.max_uses) : '') + (c.expires_at ? ' · ينتهي ' + new Date(c.expires_at * 1000).toLocaleDateString('ar-EG') : '') + (c.note ? '<div class="meta">' + esc(c.note) + '</div>' : '') + '</span><button class="btn o s" type="button" data-tg="' + esc(c.code) + '" data-on="' + (c.active ? 0 : 1) + '">' + (c.active ? 'إيقاف' : 'تفعيل') + '</button></div>';
      }).join('') : '<p class="empty">لا توجد أكواد.</p>') + '</div>';
    $('#cadd').onclick = async function (e) {
      var b = e.currentTarget, d = latin($('#cd').value).replace(/\D/g, ''), m = latin($('#cm').value).replace(/\D/g, '');
      b.disabled = true;
      var r = await api('/api/admin/rf/store/coupon', { method: 'POST', body: { code: $('#cc').value.trim(), kind: $('#ck').value, value: Number(latin($('#cv').value).replace(/\D/g, '')) || 0, max_uses: m === '' ? null : Number(m), expires_at: d === '' ? null : Math.floor(Date.now() / 1000) + Number(d) * 86400, note: $('#cn').value.trim() } });
      b.disabled = false; if (!r.ok) { $('#cer').textContent = r.error || 'تعذّرت الإضافة.'; return; }
      toast('تمت الإضافة ✔'); cpn();
    };
    $('#sbody').onclick = async function (e) { var b = e.target.closest('[data-tg]'); if (!b) return; var r = await api('/api/admin/rf/store/coupon/toggle', { method: 'POST', body: { code: b.dataset.tg, active: b.dataset.on === '1' } }); toast(r.ok ? 'تم ✔' : (r.error || 'تعذّر.'), !r.ok); cpn(); };
  }

  /* ---------- settings ---------- */
  async function sett() {
    var j = await api('/api/admin/rf/store/settings');
    if (!j.ok) { $('#sbody').innerHTML = '<p class="empty">' + esc(j.error || 'تعذّر التحميل.') + '</p>'; return; }
    var s = j.settings, gws = j.gateways || [];
    var ms = s.methods.map(function (m, i) {
      return '<div class="card"><label class="s-ck"><input type="checkbox" data-me="' + i + '"' + (m.enabled ? ' checked' : '') + '><b>' + esc(m.label) + '</b></label><div class="s-in"><input class="fld ltr" data-ma="' + i + '" placeholder="الرقم أو الحساب" value="' + esc(m.account) + '" maxlength="80"><input class="fld" data-mh="' + i + '" placeholder="اسم صاحب الحساب" value="' + esc(m.holder) + '" maxlength="60"></div></div>';
    }).join('');
    $('#sbody').innerHTML = '<h3>طرق الدفع</h3><p class="meta">الأرقام تُحفظ هنا في قاعدة البيانات وتظهر في رسالة الدفع للعميل فقط.</p>' + ms +
      '<div class="card"><h3>نص رسالة الدفع</h3><p class="meta">المتغيرات: {name} {order} {item} {amount} {discount} {methods}</p><textarea class="fld s-msg" id="trp" maxlength="800">' + esc(s.reply_tpl) + '</textarea>' +
      '<h3>نص رسالة التذكير</h3><textarea class="fld s-msg" id="trm" style="min-height:90px" maxlength="800">' + esc(s.reminder_tpl) + '</textarea>' +
      '<h3>نص رسالة التسليم</h3><textarea class="fld s-msg" id="tdl" style="min-height:110px" maxlength="800">' + esc(s.deliver_tpl) + '</textarea></div>' +
      '<div class="card"><h3>ختم المشتري على الملفات</h3><select class="fld" id="sst"><option value="off"' + (s.stamp_mode === 'off' ? ' selected' : '') + '>متوقف</option><option value="worker"' + (s.stamp_mode === 'worker' ? ' selected' : '') + '>مفعّل (يلزم نسخة الـAPI الخاصة بالختم وخطة Cloudflare المدفوعة)</option></select></div>' +
      '<div class="card"><h3>بوابة الدفع الإلكتروني</h3><select class="fld" id="gp"><option value="">لا يوجد</option>' + gws.map(function (g) { return '<option value="' + g.id + '"' + (s.gateway.provider === g.id ? ' selected' : '') + '>' + esc(g.id) + (g.ready ? ' (المفاتيح مضافة)' : ' (المفاتيح غير مضافة)') + '</option>'; }).join('') + '</select>' +
      '<label class="s-ck"><input type="checkbox" id="ge"' + (s.gateway.enabled ? ' checked' : '') + '>تفعيل الدفع الإلكتروني للعملاء</label><p class="meta">لا يمكن التفعيل قبل إضافة مفاتيح البوابة في أسرار الـAPI على Cloudflare.</p></div>' +
      '<div class="er" id="ser2" role="alert"></div><button class="btn" type="button" id="ssv">حفظ الإعدادات</button>';
    $('#ssv').onclick = async function (e) {
      var b = e.currentTarget; b.disabled = true;
      var methods = s.methods.map(function (m, i) { return { id: m.id, label: m.label, account: $('[data-ma="' + i + '"]').value.trim(), holder: $('[data-mh="' + i + '"]').value.trim(), enabled: $('[data-me="' + i + '"]').checked }; });
      var r = await api('/api/admin/rf/store/settings', { method: 'POST', body: { methods: methods, reply_tpl: $('#trp').value, reminder_tpl: $('#trm').value, deliver_tpl: $('#tdl').value, stamp_mode: $('#sst').value, gateway: { provider: $('#gp').value, enabled: $('#ge').checked } } });
      b.disabled = false; if (!r.ok) { $('#ser2').textContent = r.error || 'تعذّر الحفظ.'; return; }
      $('#ser2').textContent = ''; toast('تم حفظ الإعدادات ✔');
    };
  }

  ADM.addTab({ id: 'store', label: 'المتجر', perm: 'orders', view: view });
})();
