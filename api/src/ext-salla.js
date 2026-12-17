// =====================================================================
// ext-salla.js — Salla (سلة) as the Saudi payment/invoice engine. Prefix: sl.
//   PUBLIC  POST /api/salla/webhook     Salla calls this when an order is paid.
//   ADMIN   GET  /api/admin/rf/store/salla            recent webhook events (status, why held)
//           POST /api/admin/rf/store/salla/retry      { id }  re-run a held event
// Salla owns: checkout, payment, VAT invoice, customer receipt. We own: the teacher room,
// entitlements, optional per-buyer stamp, the sales ledger.
// Mapping: Salla product SKU == files.code (set in المتجر ← الكتالوج).
// Security: secret in Worker env SALLA_WEBHOOK_SECRET. Accepted proofs (any one):
//   X-Salla-Signature = hex HMAC-SHA256(secret, body)  |  hex SHA256(secret+body)  |  Authorization: Bearer <secret>  |  ?t=<secret>
// UNVERIFIED against live Salla payloads: every event is logged raw in salla_events; anything we can't
// map lands there as 'held' with the reason, so the first real test order shows exactly what to adjust.
// =====================================================================
const SL_RAW_MAX = 12000;
const SL_PAID_STATUS = new Set(['paid', 'completed', 'captured', 'authorized']);
const SL_PAID_SLUG = new Set(['completed', 'delivered', 'delivering', 'in_progress', 'shipped']);

EXT_ENSURE.push(async (env) => {
  try {
    await env.DB.batch([
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS salla_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, event TEXT, salla_id TEXT, status TEXT NOT NULL,
        reason TEXT, phone TEXT, name TEXT, amount INTEGER, order_ids TEXT, raw TEXT)`),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_salla_id ON salla_events(salla_id)'),
    ]);
  } catch (e) { /* parallel request created it */ }
});

const slHex = (buf) => [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, '0')).join('');
async function slHmac(secret, body) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return slHex(await crypto.subtle.sign('HMAC', key, enc.encode(body)));
}
async function slVerify(req, env, url, body) {
  const secret = env.SALLA_WEBHOOK_SECRET;
  if (typeof secret !== 'string' || secret.length < 8) return false;
  const sig = (req.headers.get('X-Salla-Signature') || '').trim().toLowerCase();
  const bearer = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
  const q = url.searchParams.get('t') || '';
  if (sig && (safeEq(sig, await slHmac(secret, body)) || safeEq(sig, await sha256(secret + body)))) return true;
  if (bearer && safeEq(bearer, secret)) return true;
  if (q && safeEq(q, secret)) return true;
  return false;
}

const slNum = (v) => {
  if (v == null) return null;
  if (typeof v === 'object') return slNum(v.amount != null ? v.amount : v.total != null ? v.total : null);
  const n = Number(v); return Number.isFinite(n) ? n : null;
};
function slParse(body) {
  const ev = String(body.event || '');
  const d = body.data && typeof body.data === 'object' ? body.data : {};
  const slug = String((d.status && (d.status.slug || d.status.name)) || '').toLowerCase().replace(/\s+/g, '_');
  const pstat = String(d.payment_status || (d.payment && d.payment.status) || '').toLowerCase();
  const paid = SL_PAID_STATUS.has(pstat) || (ev.startsWith('order.') && SL_PAID_SLUG.has(slug));
  const cu = d.customer || {};
  const mobile = String(cu.mobile || cu.phone || '').replace(/\D/g, '');
  const code = String(cu.mobile_code || cu.country_code || '+966').replace(/\D/g, '') || '966';
  const phone = mobile ? (mobile.startsWith(code) && mobile.length > 10 ? mobile : code + mobile.replace(/^0+/, '')) : '';
  const name = [cu.first_name, cu.last_name].filter(Boolean).join(' ').trim() || String(cu.full_name || cu.name || '').trim();
  const items = (Array.isArray(d.items) ? d.items : []).map((i) => ({
    sku: String(i.sku || (i.product && i.product.sku) || '').trim(),
    name: String(i.name || (i.product && i.product.name) || ''),
    total: slNum(i.amounts && i.amounts.total) ?? slNum(i.total) ?? slNum(i.price),
    qty: Number(i.quantity) || 1,
  }));
  const total = slNum(d.amounts && d.amounts.total) ?? slNum(d.total);
  return { ev, sid: d.id != null ? String(d.id) : (d.reference_id != null ? String(d.reference_id) : ''), paid, phone, name, items, total };
}

async function slProcess(env, p, rawId) {
  const log = async (status, reason, order_ids) => {
    await env.DB.prepare('UPDATE salla_events SET status = ?1, reason = ?2, order_ids = ?3 WHERE id = ?4').bind(status, reason || null, order_ids ? order_ids.join(',') : null, rawId).run();
    return { status, reason };
  };
  if (!p.sid) return log('held', 'لا يوجد رقم طلب سلة في الحدث.');
  if (!p.paid) return log('ignored', 'الحدث ليس دفعاً مكتملاً.');
  const done = await env.DB.prepare("SELECT id FROM salla_events WHERE salla_id = ?1 AND status = 'delivered' AND id != ?2 LIMIT 1").bind(p.sid, rawId).first();
  if (done) return log('duplicate', 'سبق تسليم هذا الطلب.');
  const cp = p.phone ? cleanPhone('+' + p.phone) : { err: 'no phone' };
  if (cp.err) return log('held', 'رقم جوال المشتري غير واضح في الحدث.');
  if (!p.items.length) return log('held', 'لا توجد منتجات في الحدث.');
  const matched = [];
  for (const it of p.items) {
    const f = it.sku ? await env.DB.prepare('SELECT id, title, price FROM files WHERE UPPER(code) = UPPER(?1) AND active = 1').bind(it.sku).first() : null;
    if (!f) return log('held', 'منتج بلا رمز مطابق في الكتالوج: ' + (it.sku || it.name || '؟'));
    matched.push({ f, it });
  }
  let u = await env.DB.prepare('SELECT id, name FROM users WHERE phone = ?1').bind(cp.phone).first();
  if (!u) {
    const ins = await env.DB.prepare('INSERT INTO users (name, phone, country, role, created_at, last_seen) VALUES (?1,?2,?3,?4,?5,?5)')
      .bind(cleanText(p.name, 80) || 'عميل سلة', cp.phone, cp.country, 'معلم', now()).run();
    u = { id: ins.meta.last_row_id, name: p.name };
  }
  const single = matched.length === 1;
  const orders = [];
  for (const { f, it } of matched) {
    const oid = await ordInsert(env, { name: cleanText(p.name, 80) || u.name || 'عميل سلة', phone: cp.phone, kind: 'teacher', stage: null, grade: null, track: null, need: f.title.slice(0, 300), file_id: f.id, amount: null }, 'salla');
    if (!oid) return log('held', 'تعذّر إنشاء الطلب.');
    await env.DB.prepare("UPDATE orders SET user_id = ?1, status = 'awaiting_payment' WHERE id = ?2").bind(u.id, oid).run();
    const paidAmt = single ? (p.total != null ? p.total : it.total) : it.total;
    const r = await stConfirm(env, oid, 'salla', 'salla:' + p.sid, 'salla', paidAmt != null ? { amount: paidAmt } : {});
    if (r.err && !r.already) return log('held', r.err, orders);
    orders.push(oid);
  }
  await env.DB.prepare('UPDATE salla_events SET amount = ?1, phone = ?2, name = ?3 WHERE id = ?4').bind(p.total != null ? Math.round(p.total) : null, cp.phone, p.name || null, rawId).run();
  return log('delivered', null, orders);
}

EXT_PUBLIC.push(async (req, env, path, url) => {
  if (path !== '/api/salla/webhook' || req.method !== 'POST') return null;
  const body = await req.text();
  if (body.length > 400000) return fail(req, 'too large', 413);
  if (!(await slVerify(req, env, url, body))) return fail(req, 'unauthorized', 401);
  let j; try { j = JSON.parse(body); } catch (e) { return fail(req, 'bad json', 400); }
  const p = slParse(j || {});
  const ins = await env.DB.prepare('INSERT INTO salla_events (ts, event, salla_id, status, raw) VALUES (?1,?2,?3,?4,?5)')
    .bind(now(), p.ev.slice(0, 60), p.sid || null, 'received', body.slice(0, SL_RAW_MAX)).run();
  let res;
  try { res = await slProcess(env, p, ins.meta.last_row_id); }
  catch (e) { await env.DB.prepare("UPDATE salla_events SET status='held', reason=?1 WHERE id=?2").bind('خطأ داخلي: ' + String(e && e.message).slice(0, 120), ins.meta.last_row_id).run(); res = { status: 'held' }; }
  return reply(req, { ok: true, status: res.status });
});

EXT_ADMIN.push(async (req, env, path, url, ctx) => {
  if (!path.startsWith('/api/admin/rf/store/salla')) return null;
  const sub = path.slice('/api/admin/rf/store/'.length), m = req.method;
  if (sub === 'salla' && m === 'GET') {
    const r = await env.DB.prepare('SELECT id, ts, event, salla_id, status, reason, phone, name, amount, order_ids FROM salla_events ORDER BY id DESC LIMIT 100').all();
    return reply(req, { ok: true, events: r.results || [], configured: typeof env.SALLA_WEBHOOK_SECRET === 'string' && env.SALLA_WEBHOOK_SECRET.length >= 8 });
  }
  if (sub === 'salla/retry' && m === 'POST') {
    const b = await rj(req); const id = b && Number.isInteger(b.id) ? b.id : null;
    if (!id) return fail(req, 'حدد الحدث.');
    const e = await env.DB.prepare('SELECT id, raw, status FROM salla_events WHERE id = ?1').bind(id).first();
    if (!e || e.status !== 'held') return fail(req, 'الحدث غير موجود أو ليس معلّقاً.', 404);
    let j; try { j = JSON.parse(e.raw); } catch (x) { return fail(req, 'تعذّر قراءة الحدث المحفوظ (مقتطع).', 409); }
    const r = await slProcess(env, slParse(j), e.id);
    return reply(req, { ok: r.status === 'delivered', status: r.status, reason: r.reason || null });
  }
  return null;
});
