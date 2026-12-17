
// =====================================================================
// ext-orders.js — orders pipeline (agent C). Contract: README-EXT.md section 3 "Orders".
//   PUBLIC  POST /api/order                       -> { ok, order_id:'ANG-YYMM-NNNN' }
//   ADMIN   GET  /api/admin/rf/orders             -> { ok, orders, counts, total }
//           POST /api/admin/rf/order/status       { id, status, note? }
//           POST /api/admin/rf/order/link         { id, user_id?, file_id?, amount?, note? }
//           POST /api/admin/rf/order/create       { name?, phone?, kind, stage?, grade?, track?, need?, file_id?, file_label?, amount? }
// All top-level identifiers are prefixed `ord`.
// =====================================================================
const ORD_STATUSES = ['new', 'awaiting_payment', 'paid', 'delivered', 'cancelled'];
const ORD_KINDS = ['student', 'teacher', 'parent', 'other'];
const ORD_NEXT = {
  new: ['awaiting_payment', 'cancelled'],
  awaiting_payment: ['paid', 'cancelled', 'new'],
  paid: ['delivered', 'cancelled'],
  delivered: [],
  cancelled: ['new'], // re-open a cancelled order by mistake (not in the contract list; harmless)
};
const ORD_MAX_AMOUNT = 10000000;
let ordReady = null;

EXT_ENSURE.push(async (env) => {
  if (!ordReady) {
    ordReady = (async () => {
      await env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS orders (
          id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
          name TEXT, phone TEXT, kind TEXT NOT NULL DEFAULT 'other', stage TEXT, grade TEXT, track TEXT, need TEXT,
          file_id TEXT, user_id INTEGER, status TEXT NOT NULL DEFAULT 'new', amount INTEGER, note TEXT, handled_by TEXT)`
      ).run();
      await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_orders_status ON orders (status)').run();
      await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_orders_created ON orders (created_at)').run();
    })().catch((e) => { ordReady = null; throw e; });
  }
  return ordReady;
});

// 'ANG-2612-' for December 2026, in Asia/Riyadh time
function ordPrefix(ms) {
  const p = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Riyadh', year: 'numeric', month: '2-digit' }).formatToParts(new Date(ms));
  const y = (p.find((x) => x.type === 'year') || {}).value || '2000';
  const m = (p.find((x) => x.type === 'month') || {}).value || '01';
  return 'ANG-' + y.slice(-2) + m + '-';
}
const ordLikeEsc = (s) => s.replace(/[\\%_]/g, (c) => '\\' + c);
const ordLatin = (s) => String(s || '').replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d));

// Validate + normalise the shared order fields. mode 'public' is lenient with phone/file (silently dropped),
// mode 'admin' reports errors. Returns { err } or { v }.
async function ordParse(env, b, mode) {
  const strs = ['name', 'phone', 'kind', 'stage', 'grade', 'track', 'need', 'file_id', 'file_label'];
  for (const k of strs) if (b[k] != null && typeof b[k] !== 'string') return { err: 'بيانات غير صالحة.' };
  const name = cleanText(b.name, 80) || null;
  const stage = cleanText(b.stage, 40) || null, grade = cleanText(b.grade, 40) || null, track = cleanText(b.track, 40) || null;
  let kind = 'other';
  if (b.kind != null && b.kind !== '') {
    if (!ORD_KINDS.includes(b.kind)) return { err: 'نوع الطلب غير صحيح.' };
    kind = b.kind;
  }
  let need = cleanText(b.need, 300);
  const label = cleanText(b.file_label, 140);
  let phone = null;
  if (b.phone != null && String(b.phone).trim() !== '') {
    const raw = String(b.phone).trim();
    const cp = raw.length <= 20 ? cleanPhone(raw) : { err: 'رقم الهاتف غير صحيح، تأكد منه.' };
    if (cp.phone) phone = cp.phone;
    else if (mode === 'admin') return { err: cp.err };
  }
  let fileId = null, fileTitle = null;
  if (b.file_id != null && b.file_id !== '') {
    const ok = /^[a-f0-9]{24}$/.test(b.file_id);
    const f = ok ? await env.DB.prepare('SELECT id, title, active FROM files WHERE id = ?1').bind(b.file_id).first() : null;
    if (f && f.active) { fileId = f.id; fileTitle = f.title; }
    else if (mode === 'admin') return { err: 'الملف غير موجود أو غير مفعّل.' };
  }
  if (!need && label) need = label;
  else if (need && label && !need.includes(label)) need = (need + ' — ' + label).slice(0, 300);
  if (!need && !fileId) return { err: 'اكتب ما تطلبه أو اختر ملفاً.' };
  if (!need && fileTitle) need = fileTitle.slice(0, 300);
  let amount = null;
  if (mode === 'admin' && b.amount != null && b.amount !== '') {
    amount = toInt(b.amount, 0, ORD_MAX_AMOUNT);
    if (amount == null) return { err: 'المبلغ غير صحيح.' };
  }
  return { v: { name, phone, kind, stage, grade, track, need: need || null, file_id: fileId, amount } };
}

// race-safe insert: compute next monthly sequence, INSERT, retry on primary-key conflict (up to 5)
async function ordInsert(env, v, by) {
  for (let i = 0; i < 5; i++) {
    const t = now();
    const prefix = ordPrefix(t * 1000);
    const r = await env.DB.prepare('SELECT COALESCE(MAX(CAST(substr(id, 10) AS INTEGER)), 0) + 1 AS n FROM orders WHERE id LIKE ?1').bind(prefix + '%').first();
    const id = prefix + String((r && r.n) || 1).padStart(4, '0');
    try {
      await env.DB.prepare(
        `INSERT INTO orders (id, created_at, updated_at, name, phone, kind, stage, grade, track, need, file_id, user_id, status, amount, note, handled_by)
         VALUES (?1,?2,?2,?3,?4,?5,?6,?7,?8,?9,?10,NULL,'new',?11,NULL,?12)`
      ).bind(id, t, v.name, v.phone, v.kind, v.stage, v.grade, v.track, v.need, v.file_id, v.amount, by || null).run();
      return id;
    } catch (e) {
      if (!/unique|constraint|primary/i.test(String(e && e.message))) throw e;
    }
  }
  return null;
}

async function ordPublic(req, env) {
  if (!(await rate(env, 'ord:' + ip(req), 12, 3600))) return fail(req, 'محاولات كثيرة، جرّب بعد قليل.', 429);
  const b = await rj(req);
  if (!b) return fail(req, 'طلب غير صالح.');
  const p = await ordParse(env, b, 'public');
  if (p.err) return fail(req, p.err);
  p.v.amount = null; // the public form can never set a price
  const id = await ordInsert(env, p.v, null);
  if (!id) return fail(req, 'تعذّر تسجيل الطلب، جرّب مرة أخرى.', 503);
  return reply(req, { ok: true, order_id: id });
}

EXT_PUBLIC.push(async (req, env, path) => {
  if (path === '/api/order' && req.method === 'POST') return await ordPublic(req, env);
  return null;
});

EXT_ADMIN.push(async (req, env, path, url, ctx) => {
  if (!path.startsWith('/api/admin/rf/order')) return null;
  const m = req.method;
  const by = (ctx && ctx.by) || 'admin';

  if (path === '/api/admin/rf/orders' && m === 'GET') {
    const sp = url.searchParams;
    const st = sp.get('status');
    if (st && !ORD_STATUSES.includes(st)) return fail(req, 'حالة غير صحيحة.');
    const qraw = ordLatin(cleanText(sp.get('q'), 60));
    const q = qraw ? '%' + ordLikeEsc(qraw) + '%' : null;
    const limit = toInt(sp.get('limit') || '100', 1, 300) || 100;
    const offset = toInt(sp.get('offset') || '0', 0, 1000000) || 0;
    const where = `(?1 IS NULL OR o.status = ?1) AND (?2 IS NULL OR o.id LIKE ?2 ESCAPE '\\' OR o.name LIKE ?2 ESCAPE '\\' OR o.phone LIKE ?2 ESCAPE '\\' OR o.need LIKE ?2 ESCAPE '\\' OR o.note LIKE ?2 ESCAPE '\\')`;
    const [rows, tot, cnt] = await Promise.all([
      env.DB.prepare(
        `SELECT o.*, f.title AS file_title, u.name AS user_name FROM orders o
         LEFT JOIN files f ON f.id = o.file_id LEFT JOIN users u ON u.id = o.user_id
         WHERE ${where} ORDER BY o.created_at DESC, o.id DESC LIMIT ?3 OFFSET ?4`
      ).bind(st || null, q, limit, offset).all(),
      env.DB.prepare(`SELECT COUNT(*) AS n FROM orders o WHERE ${where}`).bind(st || null, q).first(),
      env.DB.prepare('SELECT status, COUNT(*) AS n FROM orders GROUP BY status').all(),
    ]);
    const counts = { new: 0, awaiting_payment: 0, paid: 0, delivered: 0, cancelled: 0 };
    for (const r of cnt.results || []) if (r.status in counts) counts[r.status] = r.n;
    return reply(req, { ok: true, orders: rows.results || [], counts, total: tot ? tot.n : 0 });
  }

  if (path === '/api/admin/rf/order/status' && m === 'POST') {
    const b = await rj(req);
    const id = b && typeof b.id === 'string' && /^ANG-\d{4}-\d{4,}$/.test(b.id) ? b.id : null;
    if (!id || !ORD_STATUSES.includes(b.status)) return fail(req, 'طلب غير صالح.');
    const o = await env.DB.prepare('SELECT id, status FROM orders WHERE id = ?1').bind(id).first();
    if (!o) return fail(req, 'الطلب غير موجود.', 404);
    if (o.status === b.status) return reply(req, { ok: true, status: o.status, unchanged: true });
    if (!(ORD_NEXT[o.status] || []).includes(b.status)) return fail(req, 'لا يمكن تغيير الحالة بهذه الطريقة.', 409);
    const note = b.note != null ? cleanText(b.note, 300) || null : undefined;
    const r = await env.DB.prepare(
      `UPDATE orders SET status = ?1, updated_at = ?2, handled_by = ?3, note = CASE WHEN ?6 = 1 THEN ?4 ELSE note END
       WHERE id = ?5 AND status = ?7`
    ).bind(b.status, now(), by, note === undefined ? null : note, id, note === undefined ? 0 : 1, o.status).run();
    if (!r.meta || !r.meta.changes) return fail(req, 'تغيّرت حالة الطلب للتو، حدّث الصفحة.', 409);
    await audit(env, 'order_status', `${id}:${o.status}>${b.status}`);
    return reply(req, { ok: true, status: b.status });
  }

  if (path === '/api/admin/rf/order/link' && m === 'POST') {
    const b = await rj(req);
    const id = b && typeof b.id === 'string' && /^ANG-\d{4}-\d{4,}$/.test(b.id) ? b.id : null;
    if (!id) return fail(req, 'طلب غير صالح.');
    const o = await env.DB.prepare('SELECT * FROM orders WHERE id = ?1').bind(id).first();
    if (!o) return fail(req, 'الطلب غير موجود.', 404);
    const n = { user_id: o.user_id, file_id: o.file_id, amount: o.amount, note: o.note };
    if ('user_id' in b) {
      if (b.user_id === null) n.user_id = null;
      else {
        const uid = toInt(b.user_id, 1, 2147483647);
        const u = uid && (await env.DB.prepare('SELECT id FROM users WHERE id = ?1').bind(uid).first());
        if (!u) return fail(req, 'المعلم غير موجود.', 404);
        n.user_id = uid;
      }
    }
    if ('file_id' in b) {
      if (b.file_id === null || b.file_id === '') n.file_id = null;
      else {
        const f = typeof b.file_id === 'string' && /^[a-f0-9]{24}$/.test(b.file_id) && (await env.DB.prepare('SELECT id FROM files WHERE id = ?1').bind(b.file_id).first());
        if (!f) return fail(req, 'الملف غير موجود.', 404);
        n.file_id = f.id;
      }
    }
    if ('amount' in b) {
      if (b.amount === null || b.amount === '') n.amount = null;
      else { const a = toInt(b.amount, 0, ORD_MAX_AMOUNT); if (a == null) return fail(req, 'المبلغ غير صحيح.'); n.amount = a; }
    }
    if ('note' in b) n.note = cleanText(b.note, 300) || null;
    await env.DB.prepare('UPDATE orders SET user_id = ?1, file_id = ?2, amount = ?3, note = ?4, updated_at = ?5, handled_by = ?6 WHERE id = ?7')
      .bind(n.user_id, n.file_id, n.amount, n.note, now(), by, id).run();
    await audit(env, 'order_link', id);
    return reply(req, { ok: true });
  }

  if (path === '/api/admin/rf/order/create' && m === 'POST') {
    const b = await rj(req);
    if (!b) return fail(req, 'طلب غير صالح.');
    const p = await ordParse(env, b, 'admin');
    if (p.err) return fail(req, p.err);
    const id = await ordInsert(env, p.v, by);
    if (!id) return fail(req, 'تعذّر تسجيل الطلب، جرّب مرة أخرى.', 503);
    await audit(env, 'order_create', id);
    return reply(req, { ok: true, order_id: id });
  }
  return null;
});
