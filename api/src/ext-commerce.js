// =====================================================================
// ext-commerce.js — Commerce backend (agent A). Concatenated AFTER 00-core.js. Prefix: cm
//   Tables: files.price, payments, expenses.  Money = integer SAR.  Day-bucketing = Asia/Riyadh.
//   Admin:  /api/admin/rf/{prices,file/price,sale,refund,payments,sales/summary,sales/overview,
//                          expense,expenses,expense/delete,export/payments,statement}
//   Room:   GET /api/room/statement?month=YYYY-MM  (partners only)
//   NO profit-sharing between owners anywhere (by design).
// =====================================================================
const CM_METHODS = ['salla', 'bank', 'stc_pay', 'cash', 'other', 'free'];
const CM_METHOD_AR = { salla: 'سلة (دفع إلكتروني)', bank: 'تحويل بنكي', stc_pay: 'STC Pay', cash: 'نقداً', other: 'أخرى', free: 'مجاني (هدية)' };
const CM_STATUS_AR = { paid: 'مدفوع', refunded: 'مسترد', partial_refund: 'استرداد جزئي' };
const CM_MAX_AMOUNT = 10000000;
const CM_ID24 = /^[a-f0-9]{24}$/;
const CM_ORDER_ID = /^[A-Za-z0-9-]{1,32}$/;
const CM_MAX_TS = 4102444800;

// ---- migrations ----
EXT_ENSURE.push(async (env) => {
  const r = await env.DB.prepare('PRAGMA table_info(files)').all();
  if (!(r.results || []).some((c) => c.name === 'price')) {
    try { await env.DB.prepare('ALTER TABLE files ADD COLUMN price INTEGER').run(); } catch (e) { /* added by a parallel request */ }
  }
  const stmts = [
    `CREATE TABLE IF NOT EXISTS payments (
       id TEXT PRIMARY KEY, ts INTEGER NOT NULL, order_id TEXT, user_id INTEGER, file_id TEXT, ent_id TEXT,
       amount INTEGER NOT NULL, method TEXT NOT NULL, ref TEXT, note TEXT, status TEXT NOT NULL DEFAULT 'paid',
       refunded_amount INTEGER NOT NULL DEFAULT 0, refunded_at INTEGER, "by" TEXT)`,
    `CREATE TABLE IF NOT EXISTS expenses (
       id TEXT PRIMARY KEY, ts INTEGER NOT NULL, category TEXT NOT NULL, amount INTEGER NOT NULL, note TEXT, "by" TEXT)`,
    'CREATE INDEX IF NOT EXISTS idx_payments_ts ON payments(ts)',
    'CREATE INDEX IF NOT EXISTS idx_payments_user ON payments(user_id)',
    'CREATE INDEX IF NOT EXISTS idx_payments_file ON payments(file_id)',
    'CREATE INDEX IF NOT EXISTS idx_payments_order ON payments(order_id)',
    'CREATE INDEX IF NOT EXISTS idx_expenses_ts ON expenses(ts)',
  ];
  for (const s of stmts) await env.DB.prepare(s).run();
  try { await env.DB.prepare("CREATE UNIQUE INDEX IF NOT EXISTS ux_pay_order ON payments(order_id) WHERE order_id IS NOT NULL AND status != 'refunded'").run(); } catch (e) {}
});

// ---- Asia/Riyadh calendar helpers (DST-aware through Intl) ----
let cmFmt = null;
function cmParts(ts) {
  if (!cmFmt) {
    cmFmt = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Riyadh', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
  }
  const o = {};
  for (const p of cmFmt.formatToParts(new Date(ts * 1000))) if (p.type !== 'literal') o[p.type] = Number(p.value);
  return o;
}
const cmPad = (n) => String(n).padStart(2, '0');
function cmKey(ts) { const p = cmParts(ts); return `${p.year}-${cmPad(p.month)}-${cmPad(p.day)}`; }
function cmHm(ts) { const p = cmParts(ts); return `${cmKey(ts)} ${cmPad(p.hour)}:${cmPad(p.minute)}`; }
// unix seconds of the first instant of Cairo calendar day (y, m, d); (m, d) may overflow and are normalised
function cmDayStart(y, m, d) {
  const n = new Date(Date.UTC(y, m - 1, d));
  const target = `${n.getUTCFullYear()}-${cmPad(n.getUTCMonth() + 1)}-${cmPad(n.getUTCDate())}`;
  let s = Math.floor(n.getTime() / 1000) - 3 * 3600; // earliest candidate (UTC+3)
  for (let i = 0; i < 5 && cmKey(s) < target; i++) s += 3600; // transitions happen on the hour
  return s;
}
function cmMonthRange(ym) {
  const m = /^(20\d\d)-(0[1-9]|1[0-2])$/.exec(ym || '');
  if (!m) return null;
  const y = Number(m[1]), mo = Number(m[2]);
  return { from: cmDayStart(y, mo, 1), to: cmDayStart(y, mo + 1, 1), month: `${m[1]}-${m[2]}` };
}
function cmCurMonth(t) { const p = cmParts(t); return cmMonthRange(`${p.year}-${cmPad(p.month)}`); }
function cmToday(t) { const p = cmParts(t); return { from: cmDayStart(p.year, p.month, p.day), to: cmDayStart(p.year, p.month, p.day + 1) }; }

// ---- small utils ----
async function cmAudit(env, action, ref) { try { await audit(env, action, ref); } catch (e) { console.error('cm audit', e && e.message); } }
function cmRange(url, defFrom, defTo) {
  const f = toInt(url.searchParams.get('from'), 0, CM_MAX_TS);
  const t = toInt(url.searchParams.get('to'), 0, CM_MAX_TS);
  return { from: f == null ? defFrom : f, to: t == null ? defTo : t };
}
const cmEsc = (s) => String(s).replace(/[!%_]/g, (c) => '!' + c);
async function cmHasOrders(env) {
  try { return !!(await env.DB.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='orders'").first()); } catch (e) { return false; }
}
const cmN = (v) => Number(v) || 0;

// ---- aggregates ----
async function cmRevenueIn(env, from, to) {
  const r = await env.DB.prepare('SELECT COALESCE(SUM(amount),0) AS revenue, COUNT(*) AS count FROM payments WHERE ts >= ?1 AND ts < ?2 AND amount > 0').bind(from, to).first();
  return { revenue: cmN(r && r.revenue), count: cmN(r && r.count) };
}
async function cmTotals(env, from, to) {
  const [p, e] = await env.DB.batch([
    env.DB.prepare(`SELECT COALESCE(SUM(amount),0) AS revenue, COALESCE(SUM(refunded_amount),0) AS refunds,
        COALESCE(SUM(CASE WHEN amount > 0 THEN 1 ELSE 0 END),0) AS count, COALESCE(SUM(CASE WHEN amount = 0 THEN 1 ELSE 0 END),0) AS free_count
      FROM payments WHERE ts >= ?1 AND ts < ?2`).bind(from, to),
    env.DB.prepare('SELECT COALESCE(SUM(amount),0) AS expenses FROM expenses WHERE ts >= ?1 AND ts < ?2').bind(from, to),
  ]);
  const a = (p.results || [])[0] || {}, b = (e.results || [])[0] || {};
  const revenue = cmN(a.revenue), refunds = cmN(a.refunds), count = cmN(a.count), expenses = cmN(b.expenses);
  const net = revenue - refunds;
  return { revenue, refunds, net, expenses, profit: net - expenses, count, avg: count ? Math.round(revenue / count) : 0, free_count: cmN(a.free_count) };
}
async function cmByMethod(env, from, to) {
  const r = await env.DB.prepare('SELECT method, COUNT(*) AS count, COALESCE(SUM(amount),0) AS revenue FROM payments WHERE ts >= ?1 AND ts < ?2 GROUP BY method ORDER BY revenue DESC, count DESC').bind(from, to).all();
  return (r.results || []).map((x) => ({ method: x.method, count: cmN(x.count), revenue: cmN(x.revenue) }));
}
async function cmByFile(env, from, to, limit) {
  const r = await env.DB.prepare(`SELECT p.file_id AS file_id, COALESCE(f.title, 'ملف محذوف') AS title, COUNT(*) AS count, COALESCE(SUM(p.amount),0) AS revenue
      FROM payments p LEFT JOIN files f ON f.id = p.file_id WHERE p.ts >= ?1 AND p.ts < ?2 AND p.amount > 0
      GROUP BY p.file_id ORDER BY revenue DESC, count DESC LIMIT ?3`).bind(from, to, limit).all();
  return (r.results || []).map((x) => ({ file_id: x.file_id, title: x.title, count: cmN(x.count), revenue: cmN(x.revenue) }));
}
async function cmStatementData(env, ym) {
  const rg = cmMonthRange(ym);
  const [tot, files, methods] = await Promise.all([cmTotals(env, rg.from, rg.to), cmByFile(env, rg.from, rg.to, 10), cmByMethod(env, rg.from, rg.to)]);
  return {
    ok: true, month: rg.month, from: rg.from, to: rg.to,
    revenue: tot.revenue, refunds: tot.refunds, net: tot.net, expenses: tot.expenses, profit: tot.profit, count: tot.count,
    top_files: files.map((x) => ({ title: x.title, count: x.count, revenue: x.revenue })),
    by_method: methods,
  };
}
async function cmByDay(env, from, to) {
  const r = await env.DB.prepare('SELECT ts, amount FROM payments WHERE ts >= ?1 AND ts < ?2 AND amount > 0 ORDER BY ts LIMIT 100000').bind(from, to).all();
  const m = new Map();
  for (const x of r.results || []) {
    const k = cmKey(x.ts);
    const c = m.get(k) || { d: k, revenue: 0, count: 0 };
    c.revenue += x.amount; c.count += 1; m.set(k, c);
  }
  // zero-fill short, bounded ranges so charts have no holes
  if (from > 0 && to - from <= 120 * DAY) {
    const endTs = Math.min(to - 1, now());
    if (endTs >= from) {
      const out = [];
      let p = cmParts(from);
      let d = 0;
      const last = cmKey(endTs);
      for (; d < 130; d++) {
        const n = new Date(Date.UTC(p.year, p.month - 1, p.day + d));
        const k = `${n.getUTCFullYear()}-${cmPad(n.getUTCMonth() + 1)}-${cmPad(n.getUTCDate())}`;
        if (k > last) break;
        out.push(m.get(k) || { d: k, revenue: 0, count: 0 });
      }
      return out;
    }
  }
  return [...m.values()].sort((a, b) => (a.d < b.d ? -1 : 1));
}

// ---- CSV ----
function cmCell(v) {
  if (v == null) return '';
  let s = String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

// ---- handlers ----
async function cmSale(req, env, ctx) {
  const b = await rj(req);
  if (!b) return fail(req, 'طلب غير صالح.');
  const by = (ctx && ctx.by) || 'admin';
  const uid = toInt(b.user_id, 1, 2147483647);
  if (!uid) return fail(req, 'حدد المعلم.');
  const fid = typeof b.file_id === 'string' && CM_ID24.test(b.file_id) ? b.file_id : null;
  if (!fid) return fail(req, 'حدد الملف.');
  const amount = toInt(b.amount, 0, CM_MAX_AMOUNT);
  if (amount == null) return fail(req, 'المبلغ يجب أن يكون رقماً صحيحاً بالريال.');
  const method = typeof b.method === 'string' && CM_METHODS.includes(b.method) ? b.method : null;
  if (!method) return fail(req, 'طريقة الدفع غير صحيحة.');
  if (method === 'free' && amount !== 0) return fail(req, 'الإهداء المجاني يجب أن يكون مبلغه صفراً.');
  if (method !== 'free' && amount < 1) return fail(req, 'اكتب مبلغاً أكبر من صفر، أو اختر «مجاني» للإهداء.');
  let exp;
  const t = now();
  if (!('days' in b)) return fail(req, 'حدد المدة: عدد الأيام أو دائم.');
  if (b.days === null) exp = null;
  else { const dd = toInt(b.days, 1, 3650); if (dd == null) return fail(req, 'عدد الأيام يجب أن يكون بين ١ و٣٦٥٠، أو دائم.'); exp = t + dd * DAY; }
  let orderId = null;
  if (b.order_id != null && b.order_id !== '') {
    if (typeof b.order_id !== 'string' || !CM_ORDER_ID.test(b.order_id)) return fail(req, 'رقم الطلب غير صحيح.');
    orderId = b.order_id;
  }
  const ref = cleanText(b.ref, 80) || null;
  const note = cleanText(b.note, 200) || null;

  const [u, f] = await Promise.all([
    env.DB.prepare('SELECT id FROM users WHERE id = ?1').bind(uid).first(),
    env.DB.prepare('SELECT id, active FROM files WHERE id = ?1').bind(fid).first(),
  ]);
  if (!u) return fail(req, 'المعلم غير موجود.', 404);
  if (!f) return fail(req, 'الملف غير موجود.', 404);
  if (!f.active) return fail(req, 'الملف غير مفعّل.', 409);

  // double-submit guards
  if (orderId) {
    const dup = await env.DB.prepare("SELECT id FROM payments WHERE order_id = ?1 AND status != 'refunded' LIMIT 1").bind(orderId).first();
    if (dup) return fail(req, 'هذا الطلب مسجّل له دفعة بالفعل.', 409);
  } else {
    const dup = await env.DB.prepare('SELECT id FROM payments WHERE user_id = ?1 AND file_id = ?2 AND amount = ?3 AND method = ?4 AND ts > ?5 LIMIT 1').bind(uid, fid, amount, method, t - 15).first();
    if (dup) return fail(req, 'تم تسجيل نفس العملية قبل لحظات، تأكد من القائمة قبل التكرار.', 409);
  }

  const g = await grantEnt(env, uid, fid, exp, orderId ? 'order' : 'admin', note, orderId || ref, by);
  const pid = randHex(12);
  const ins = env.DB.prepare(
    `INSERT INTO payments (id, ts, order_id, user_id, file_id, ent_id, amount, method, ref, note, status, refunded_amount, refunded_at, "by")
     VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,'paid',0,NULL,?11)`
  ).bind(pid, t, orderId, uid, fid, g.id, amount, method, ref, note, by);
  try {
    let done = false;
    if (orderId && (await cmHasOrders(env))) {
      try {
        await env.DB.batch([
          ins,
          env.DB.prepare("UPDATE orders SET status = 'delivered', amount = ?1, user_id = ?2, file_id = ?3, updated_at = ?4 WHERE id = ?5").bind(amount, uid, fid, t, orderId),
        ]);
        done = true;
      } catch (e) { /* orders shape differs: fall back to payment alone, then best-effort order update below */ }
    }
    if (!done) {
      await ins.run();
      if (orderId) {
        try {
          await env.DB.prepare("UPDATE orders SET status = 'delivered', amount = ?1, user_id = ?2, file_id = ?3, updated_at = ?4 WHERE id = ?5").bind(amount, uid, fid, t, orderId).run();
        } catch (e) { /* no such table / column: ignore */ }
      }
    }
  } catch (e) {
    await cmAudit(env, 'cm_sale_fail', `u${uid}:f${fid}:ent${g.id}:${amount}`);
    return fail(req, 'تم منح الملف لكن تعذّر تسجيل الدفعة، سجّلها يدوياً وتواصل مع المطوّر.', 500);
  }
  await cmAudit(env, 'cm_sale', `${pid}:u${uid}:f${fid}:${amount}:${method}${orderId ? ':' + orderId : ''}`);
  return reply(req, { ok: true, payment_id: pid, ent_id: g.id, renewed: g.renewed });
}

async function cmRefund(req, env, ctx) {
  const b = await rj(req);
  if (!b) return fail(req, 'طلب غير صالح.');
  const pid = typeof b.payment_id === 'string' && CM_ID24.test(b.payment_id) ? b.payment_id : null;
  if (!pid) return fail(req, 'حدد الدفعة.');
  const p = await env.DB.prepare('SELECT id, amount, refunded_amount, ent_id, order_id FROM payments WHERE id = ?1').bind(pid).first();
  if (!p) return fail(req, 'الدفعة غير موجودة.', 404);
  const remaining = p.amount - p.refunded_amount;
  let amt;
  if (b.amount == null) amt = remaining;
  else { amt = toInt(b.amount, 0, CM_MAX_AMOUNT); if (amt == null) return fail(req, 'مبلغ الاسترداد غير صحيح.'); }
  const revoke = b.revoke === true || b.revoke === 1;
  if (amt > remaining) return fail(req, `لا يمكن استرداد أكثر من المتبقي (${remaining} ر.س).`, 409);
  if (amt === 0 && !revoke) return fail(req, remaining === 0 ? 'هذه الدفعة مستردة بالكامل.' : 'اكتب مبلغ الاسترداد.', 409);
  const t = now();
  const note = cleanText(b.note, 120);
  if (amt > 0) {
    const r = await env.DB.prepare(
      `UPDATE payments SET refunded_amount = refunded_amount + ?1, refunded_at = ?2,
         status = CASE WHEN refunded_amount + ?1 >= amount THEN 'refunded' ELSE 'partial_refund' END,
         note = CASE WHEN ?3 = '' THEN note ELSE substr(COALESCE(note || ' | ', '') || 'استرداد: ' || ?3, 1, 400) END
       WHERE id = ?4 AND refunded_amount + ?1 <= amount`
    ).bind(amt, t, note, pid).run();
    if (!(r.meta && r.meta.changes > 0)) return fail(req, 'تغيّرت الدفعة للتو، حدّث الصفحة وحاول مرة أخرى.', 409);
  } else if (p.amount === 0) {
    await env.DB.prepare("UPDATE payments SET status = 'refunded', refunded_at = ?1 WHERE id = ?2").bind(t, pid).run();
  }
  let revoked = false;
  let other = null;
  if (revoke && p.ent_id) other = await env.DB.prepare("SELECT 1 AS x FROM payments WHERE ent_id = ?1 AND id != ?2 AND status != 'refunded' AND amount > 0 LIMIT 1").bind(p.ent_id, pid).first();
  if (revoke && p.ent_id && !other) {
    const r = await env.DB.prepare('UPDATE entitlements SET revoked_at = ?1 WHERE id = ?2 AND revoked_at IS NULL').bind(t, p.ent_id).run();
    revoked = !!(r.meta && r.meta.changes > 0);
    if (p.order_id) await env.DB.prepare('UPDATE entitlements SET revoked_at = ?1 WHERE order_ref = ?2 AND revoked_at IS NULL').bind(t, p.order_id).run(); // bundle: revoke every file of the order
  }
  await cmAudit(env, 'cm_refund', `${pid}:${amt}:rev${revoke ? 1 : 0}`);
  const n = await env.DB.prepare('SELECT status, refunded_amount FROM payments WHERE id = ?1').bind(pid).first();
  return reply(req, { ok: true, status: n.status, refunded_amount: n.refunded_amount, revoked });
}

async function cmPayments(req, env, url) {
  const { from, to } = cmRange(url, 0, CM_MAX_TS);
  const qraw = cleanText(url.searchParams.get('q'), 60);
  const q = qraw ? '%' + cmEsc(qraw) + '%' : null;
  const limit = toInt(url.searchParams.get('limit'), 1, 500) || 100;
  const offset = toInt(url.searchParams.get('offset'), 0, 1000000) || 0;
  const where = `p.ts >= ?1 AND p.ts < ?2 AND (?3 IS NULL OR u.name LIKE ?3 ESCAPE '!' OR u.phone LIKE ?3 ESCAPE '!' OR f.title LIKE ?3 ESCAPE '!' OR p.ref LIKE ?3 ESCAPE '!' OR p.order_id LIKE ?3 ESCAPE '!')`;
  const from_ = 'FROM payments p LEFT JOIN users u ON u.id = p.user_id LEFT JOIN files f ON f.id = p.file_id';
  const [rows, cnt] = await env.DB.batch([
    env.DB.prepare(`SELECT p.id, p.ts, p.amount, p.method, p.ref, p.note, p.status, p.refunded_amount, p.order_id, p.user_id, p.file_id, p."by" AS "by",
        u.name AS teacher_name, u.phone AS teacher_phone, f.title AS file_title ${from_} WHERE ${where} ORDER BY p.ts DESC, p.id DESC LIMIT ?4 OFFSET ?5`).bind(from, to, q, limit, offset),
    env.DB.prepare(`SELECT COUNT(*) AS n ${from_} WHERE ${where}`).bind(from, to, q),
  ]);
  return reply(req, { ok: true, payments: rows.results || [], total: cmN(((cnt.results || [])[0] || {}).n) });
}

async function cmExport(req, env, url) {
  const { from, to } = cmRange(url, 0, CM_MAX_TS);
  const r = await env.DB.prepare(
    `SELECT p.ts, u.name AS teacher_name, u.phone AS teacher_phone, f.title AS file_title, p.amount, p.method, p.ref, p.status, p.refunded_amount, p.note, p.order_id
     FROM payments p LEFT JOIN users u ON u.id = p.user_id LEFT JOIN files f ON f.id = p.file_id
     WHERE p.ts >= ?1 AND p.ts < ?2 ORDER BY p.ts DESC, p.id DESC LIMIT 20000`
  ).bind(from, to).all();
  const lines = [['التاريخ', 'المعلم', 'الجوال', 'الملف', 'المبلغ', 'الطريقة', 'المرجع', 'الحالة', 'المسترد', 'ملاحظة', 'رقم الطلب'].map(cmCell).join(',')];
  for (const x of r.results || []) {
    lines.push([
      cmHm(x.ts), x.teacher_name, x.teacher_phone, x.file_title, x.amount, CM_METHOD_AR[x.method] || x.method,
      x.ref, CM_STATUS_AR[x.status] || x.status, x.refunded_amount, x.note, x.order_id,
    ].map(cmCell).join(','));
  }
  return new Response('﻿' + lines.join('\r\n') + '\r\n', {
    status: 200,
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="payments-${cmKey(now())}.csv"`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...cors(req),
    },
  });
}

async function cmSummary(req, env, url) {
  const t = now();
  const cur = cmCurMonth(t);
  const { from, to } = cmRange(url, cur.from, cur.to);
  if (to <= from) return fail(req, 'نطاق التاريخ غير صحيح.');
  const [totals, byDay, byFile, byMethod, byTeacher, today, month] = await Promise.all([
    cmTotals(env, from, to),
    cmByDay(env, from, to),
    cmByFile(env, from, to, 50),
    cmByMethod(env, from, to),
    env.DB.prepare(`SELECT p.user_id AS user_id, COALESCE(u.name, 'محذوف') AS name, COUNT(*) AS count, COALESCE(SUM(p.amount),0) AS revenue
        FROM payments p LEFT JOIN users u ON u.id = p.user_id WHERE p.ts >= ?1 AND p.ts < ?2 AND p.amount > 0
        GROUP BY p.user_id ORDER BY revenue DESC, count DESC LIMIT 50`).bind(from, to).all(),
    cmRevenueIn(env, cmToday(t).from, cmToday(t).to),
    cmRevenueIn(env, cur.from, cur.to),
  ]);
  return reply(req, {
    ok: true, from, to, totals, by_day: byDay, by_file: byFile, by_method: byMethod,
    by_teacher: (byTeacher.results || []).map((x) => ({ user_id: x.user_id, name: x.name, count: cmN(x.count), revenue: cmN(x.revenue) })),
    today, month,
  });
}

async function cmAdmin(req, env, path, url, ctx) {
  const m = req.method;
  const by = (ctx && ctx.by) || 'admin';

  if (path === '/api/admin/rf/prices' && m === 'GET') {
    const r = await env.DB.prepare('SELECT id, price FROM files').all();
    const prices = {};
    for (const x of r.results || []) prices[x.id] = x.price == null ? null : Number(x.price);
    return reply(req, { ok: true, prices });
  }

  if (path === '/api/admin/rf/file/price' && m === 'POST') {
    const b = await rj(req);
    if (!b) return fail(req, 'طلب غير صالح.');
    const fid = typeof b.file_id === 'string' && CM_ID24.test(b.file_id) ? b.file_id : null;
    if (!fid) return fail(req, 'حدد الملف.');
    if (!('price' in b)) return fail(req, 'حدد السعر.');
    let price = null;
    if (b.price !== null) { price = toInt(b.price, 0, CM_MAX_AMOUNT); if (price == null) return fail(req, 'السعر يجب أن يكون رقماً صحيحاً بالريال.'); }
    const old = await env.DB.prepare('SELECT price FROM files WHERE id = ?1').bind(fid).first();
    if (!old) return fail(req, 'الملف غير موجود.', 404);
    await env.DB.prepare('UPDATE files SET price = ?1 WHERE id = ?2').bind(price, fid).run();
    await cmAudit(env, 'cm_price', `${fid}:${old.price == null ? 'null' : old.price}>${price == null ? 'null' : price}`);
    return reply(req, { ok: true });
  }

  if (path === '/api/admin/rf/sale' && m === 'POST') return await cmSale(req, env, ctx);
  if (path === '/api/admin/rf/refund' && m === 'POST') return await cmRefund(req, env, ctx);
  if (path === '/api/admin/rf/payments' && m === 'GET') return await cmPayments(req, env, url);
  if (path === '/api/admin/rf/sales/summary' && m === 'GET') return await cmSummary(req, env, url);
  if (path === '/api/admin/rf/export/payments' && m === 'GET') return await cmExport(req, env, url);

  if (path === '/api/admin/rf/sales/overview' && m === 'GET') {
    const t = now();
    const [today, month] = await Promise.all([cmRevenueIn(env, cmToday(t).from, cmToday(t).to), (async () => { const c = cmCurMonth(t); return cmRevenueIn(env, c.from, c.to); })()]);
    let pending = 0;
    try {
      const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM orders WHERE status IN ('new','awaiting_payment')").first();
      pending = cmN(r && r.n);
    } catch (e) { /* orders table missing */ }
    return reply(req, { ok: true, today, month, pending_orders: pending });
  }

  if (path === '/api/admin/rf/expense' && m === 'POST') {
    const b = await rj(req);
    if (!b) return fail(req, 'طلب غير صالح.');
    const category = cleanText(b.category, 40);
    if (!category) return fail(req, 'اكتب بند المصروف.');
    const amount = toInt(b.amount, 1, CM_MAX_AMOUNT);
    if (amount == null) return fail(req, 'المبلغ يجب أن يكون رقماً صحيحاً أكبر من صفر.');
    let ts = now();
    if (b.ts != null) { ts = toInt(b.ts, 946684800, ts + 2 * DAY); if (ts == null) return fail(req, 'التاريخ غير صحيح.'); }
    const note = cleanText(b.note, 200) || null;
    const id = randHex(12);
    await env.DB.prepare('INSERT INTO expenses (id, ts, category, amount, note, "by") VALUES (?1,?2,?3,?4,?5,?6)').bind(id, ts, category, amount, note, by).run();
    await cmAudit(env, 'cm_expense', `${id}:${amount}`);
    return reply(req, { ok: true, id });
  }

  if (path === '/api/admin/rf/expenses' && m === 'GET') {
    const { from, to } = cmRange(url, 0, CM_MAX_TS);
    const r = await env.DB.prepare('SELECT id, ts, category, amount, note, "by" AS "by" FROM expenses WHERE ts >= ?1 AND ts < ?2 ORDER BY ts DESC, id DESC LIMIT 1000').bind(from, to).all();
    const rows = r.results || [];
    const s = await env.DB.prepare('SELECT COALESCE(SUM(amount),0) AS s, COUNT(*) AS n FROM expenses WHERE ts >= ?1 AND ts < ?2').bind(from, to).first();
    // total = sum of amounts (EGP) in range; count = number of rows in range
    return reply(req, { ok: true, expenses: rows, total: cmN(s && s.s), count: cmN(s && s.n) });
  }

  if (path === '/api/admin/rf/expense/delete' && m === 'POST') {
    const b = await rj(req);
    const id = b && typeof b.id === 'string' && CM_ID24.test(b.id) ? b.id : null;
    if (!id) return fail(req, 'طلب غير صالح.');
    const e = await env.DB.prepare('SELECT amount FROM expenses WHERE id = ?1').bind(id).first();
    if (!e) return fail(req, 'المصروف غير موجود.', 404);
    await env.DB.prepare('DELETE FROM expenses WHERE id = ?1').bind(id).run();
    await cmAudit(env, 'cm_expense_del', `${id}:${e.amount}`);
    return reply(req, { ok: true });
  }

  if (path === '/api/admin/rf/statement' && m === 'GET') {
    const ym = url.searchParams.get('month') || cmCurMonth(now()).month;
    if (!cmMonthRange(ym)) return fail(req, 'الشهر غير صحيح (YYYY-MM).');
    return reply(req, await cmStatementData(env, ym));
  }
  return null;
}

EXT_ADMIN.push(async (req, env, path, url, ctx) => {
  if (!path.startsWith('/api/admin/rf/')) return null;
  try { return await cmAdmin(req, env, path, url, ctx); }
  catch (e) { console.error('cm', path, e && e.message); return fail(req, 'تعذّر تنفيذ الطلب، حاول مرة أخرى.', 500); }
});

EXT_ROOM.push(async (req, env, path, url, u) => {
  if (path !== '/api/room/statement' || req.method !== 'GET') return null;
  if (!u || Number(u.is_partner) !== 1 || Number(u.must_change) === 1) return fail(req, 'غير مصرّح لك بهذه الصفحة.', 403);
  try {
    const ym = url.searchParams.get('month') || cmCurMonth(now()).month;
    if (!cmMonthRange(ym)) return fail(req, 'الشهر غير صحيح (YYYY-MM).');
    return reply(req, await cmStatementData(env, ym));
  } catch (e) { console.error('cm room', e && e.message); return fail(req, 'تعذّر تنفيذ الطلب، حاول مرة أخرى.', 500); }
});
