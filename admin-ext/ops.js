/* admin-ext/ops.js — tab «النظام»: backups, audit log, health (owner only). Agent E. */
(function () {
  if (!window.ADM) return;
  const LABELS = {
    login: 'تسجيل دخول', answer: 'رد على سؤال', hide: 'إخفاء سؤال', unhide: 'إظهار سؤال', deluser: 'حذف مستخدم',
    session_add: 'إضافة جلسة', session_del: 'حذف جلسة', room_lock: 'قفل غرفة بعد محاولات خاطئة',
    rf_file_upload: 'رفع ملف', rf_file_update: 'تعديل ملف', rf_file_delete: 'حذف ملف', rf_disable: 'إيقاف غرفة معلم',
    rf_enable: 'تفعيل غرفة معلم', rf_pin_reset: 'إعادة ضبط الرمز السري', rf_grant: 'منح ملف لمعلم', rf_grant_all: 'منح ملف لكل المعلمين',
    rf_partner: 'تغيير صفة الشريك', rf_revoke: 'إيقاف صلاحية', rf_extend: 'تمديد صلاحية',
    backup_auto: 'نسخة احتياطية تلقائية', backup_manual: 'نسخة احتياطية يدوية', backup_fail: 'فشل النسخ الاحتياطي',
    rf_sale: 'تسجيل بيع', rf_refund: 'استرداد مبلغ', rf_expense: 'تسجيل مصروف', rf_price: 'تحديد سعر',
    rf_admin_create: 'إضافة عضو فريق', rf_admin_reset: 'إعادة ضبط رمز عضو', rf_admin_toggle: 'تفعيل/إيقاف عضو',
  };
  const TNAME = { users: 'معلمون ومستخدمون', files: 'ملفات', entitlements: 'صلاحيات', downloads: 'تحميلات', orders: 'طلبات', payments: 'مدفوعات', expenses: 'مصروفات', asks: 'أسئلة', sessions: 'جلسات', room_kv: 'بيانات الغرف', audit_log: 'سجل العمليات' };
  const lbl = (a) => LABELS[a] || String(a || '');
  let busy = false, auditRows = [], auditMore = false;

  const box = (id, title, body) => `<div class="card ssec" id="${id}"><h2>${title}</h2>${body}</div>`;
  const errCard = (id, title, msg, retry) => box(id, title, `<p class="empty" style="padding:6px 0">${esc(msg)}<br><button class="btn o s" type="button" data-retry="${retry}" style="margin-top:10px">إعادة المحاولة</button></p>`);

  function backupsHtml(j) {
    if (!j.ok) return errCard('bkS', 'النسخ الاحتياطي', j.error || 'تعذّر تحميل النسخ.', 'bk');
    const rows = j.backups || [];
    const list = rows.length ? rows.map((b) => `<div class="srow"><span class="sn" dir="ltr" style="text-align:start">${esc(b.key.replace('backups/', ''))}</span>
      <button class="btn o s" type="button" data-dl="${esc(b.key)}">تنزيل</button>
      <span class="sm">${esc(b.ts ? tfmt(b.ts) : '')} · ${esc(fsize(b.size))}</span></div>`).join('')
      : '<p class="empty" style="padding:6px 0">لا توجد نسخ بعد. اضغط «نسخ الآن».</p>';
    return `<h2>النسخ الاحتياطي</h2><p class="meta">تُؤخذ نسخة تلقائياً كل يوم وتُحفظ آخر ٣٠ نسخة.</p>
      <div class="act"><button class="btn" id="bkRun" type="button"${busy ? ' disabled' : ''}>${busy ? 'جارٍ النسخ…' : 'نسخ الآن'}</button></div>
      <div id="bkMsg" class="er" role="status"></div>${list}`;
  }
  async function loadBackups() {
    const el = $('#bkS'); if (!el) return;
    el.innerHTML = '<p class="empty" style="padding:6px 0">جارٍ التحميل…</p>';
    const j = await api('/api/admin/rf/backups');
    const e2 = $('#bkS'); if (!e2) return;
    e2.innerHTML = backupsHtml(j);
  }
  async function runBackup() {
    if (busy) return; busy = true;
    const b = $('#bkRun'); if (b) { b.disabled = true; b.textContent = 'جارٍ النسخ…'; }
    const j = await api('/api/admin/rf/backup/run', { method: 'POST', body: {} });
    busy = false;
    if (j.ok) toast('تم إنشاء النسخة الاحتياطية ✔'); else toast(j.error || 'تعذّر إنشاء النسخة.', true);
    await Promise.all([loadBackups(), loadHealth(), loadAudit(true)]);
  }
  async function download(key, btn) {
    btn.disabled = true;
    try {
      const r = await fetch(API + '/api/admin/rf/backup/download?key=' + encodeURIComponent(key), { headers: { Authorization: 'Bearer ' + TOK } });
      if (!r.ok) { let m = 'تعذّر التنزيل.'; try { m = (await r.json()).error || m; } catch (e) { } toast(m, true); return; }
      const blob = await r.blob();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = 'anglomania-' + key.replace('backups/', '');
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    } catch (e) { toast('تعذّر الاتصال بالخادم.', true); } finally { btn.disabled = false; }
  }

  function auditRowsHtml() {
    if (!auditRows.length) return '<p class="empty" style="padding:6px 0">لا توجد عمليات مسجّلة.</p>';
    return auditRows.map((r) => `<div class="srow"><span class="sn">${esc(lbl(r.action))}</span><span class="sv meta">${esc(tfmt(r.ts))}</span>${r.ref ? `<span class="sm" dir="auto">${esc(r.ref)}</span>` : ''}</div>`).join('')
      + (auditMore ? '<div class="act"><button class="btn o s" id="auMore" type="button">عرض المزيد</button></div>' : '');
  }
  async function loadAudit(reset) {
    const el = $('#auS'); if (!el) return;
    if (reset) { auditRows = []; auditMore = false; el.innerHTML = '<h2>سجل العمليات</h2><p class="empty" style="padding:6px 0">جارٍ التحميل…</p>'; }
    const j = await api('/api/admin/rf/audit?limit=50&offset=' + auditRows.length);
    const e2 = $('#auS'); if (!e2) return;
    if (!j.ok) { e2.innerHTML = `<h2>سجل العمليات</h2><p class="empty" style="padding:6px 0">${esc(j.error || 'تعذّر تحميل السجل.')}<br><button class="btn o s" type="button" data-retry="au" style="margin-top:10px">إعادة المحاولة</button></p>`; return; }
    auditRows = auditRows.concat(j.rows || []); auditMore = !!j.more;
    e2.innerHTML = '<h2>سجل العمليات</h2>' + auditRowsHtml();
  }

  async function loadHealth() {
    const el = $('#heS'); if (!el) return;
    el.innerHTML = '<h2>سلامة النظام</h2><p class="empty" style="padding:6px 0">جارٍ التحميل…</p>';
    const j = await api('/api/admin/rf/health');
    const e2 = $('#heS'); if (!e2) return;
    if (!j.ok) { e2.innerHTML = `<h2>سلامة النظام</h2><p class="empty" style="padding:6px 0">${esc(j.error || 'تعذّر التحميل.')}<br><button class="btn o s" type="button" data-retry="he" style="margin-top:10px">إعادة المحاولة</button></p>`; return; }
    const lb = j.last_backup;
    const stale = !lb || (Date.now() / 1000 - lb.ts) > 2 * 86400;
    const tiles = [
      `<div class="tile ${stale ? 'hot' : ''}"><b style="font-size:20px">${lb ? esc(tfmt(lb.ts)) : 'لا يوجد'}</b><span>آخر نسخة احتياطية</span></div>`,
      `<div class="tile"><b>${ar(j.downloads_24h || 0)}</b><span>تحميلات آخر ٢٤ ساعة</span></div>`,
      `<div class="tile"><b>${ar(j.cap || 0)}</b><span>الحد اليومي لكل معلم</span></div>`,
      j.db_size ? `<div class="tile"><b style="font-size:22px">${esc(fsize(j.db_size))}</b><span>حجم قاعدة البيانات</span></div>` : '',
    ].join('');
    const counts = Object.entries(j.tables || {}).map(([k, v]) => `<div class="srow"><span class="sn">${esc(TNAME[k] || k)}</span><span class="sv">${ar(v)}</span></div>`).join('');
    const top = j.top || [];
    const topH = top.length ? top.map((t) => `<div class="srow"><span class="sn">${esc(t.name || ('#' + t.user_id))}</span><span class="sv">${ar(t.count)} تحميل</span>${t.high ? '<span class="tag w">مرتفع</span>' : ''}</div>`).join('')
      : '<p class="empty" style="padding:6px 0">لا تحميلات في آخر ٢٤ ساعة.</p>';
    const warn = top.some((t) => t.high) ? `<p class="warn" style="margin:10px 0">تنبيه: معلم حمّل أكثر من نصف الحد اليومي. راجع النشاط قبل أن يصل إلى الحد.</p>` : '';
    e2.innerHTML = `<h2>سلامة النظام</h2>${warn}<div class="tiles" style="grid-template-columns:repeat(2,1fr);margin-top:10px">${tiles}</div>
      <h2 style="font-size:18px">الأكثر تحميلاً (٢٤ ساعة)</h2>${topH}
      <h2 style="font-size:18px;margin-top:12px">عدد السجلات</h2>${counts || '<p class="empty">—</p>'}`;
  }

  async function view() {
    $('#pane').innerHTML = `<div class="card ssec" id="bkS"></div><div class="card ssec" id="heS"></div><div class="card ssec" id="auS"></div>`;
    await Promise.all([loadBackups(), loadHealth(), loadAudit(true)]);
  }

  document.addEventListener('click', (e) => {
    const t = e.target.closest('button'); if (!t || !$('#pane').contains(t)) return;
    if (t.id === 'bkRun') runBackup();
    else if (t.dataset.dl) download(t.dataset.dl, t);
    else if (t.id === 'auMore') { t.disabled = true; loadAudit(false); }
    else if (t.dataset.retry === 'bk') loadBackups();
    else if (t.dataset.retry === 'he') loadHealth();
    else if (t.dataset.retry === 'au') loadAudit(true);
  });

  ADM.addTab({ id: 'ops', label: 'النظام', perm: 'ops', view });
})();
