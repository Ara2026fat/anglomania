// =====================================================================
// ext-store.js — storefront backbone. Prefix: st. Money = integer SAR.
//   Tables: store_settings, bundles, bundle_items, coupons, pay_intents; files.code; orders.{bundle_id,coupon,discount,pay_method}
//   PUBLIC  GET  /api/store/catalog            -> files (code, price) + bundles
//           POST /api/store/coupon             { code, file_id?|bundle_id? } -> price after discount
//           POST /api/store/order              { name, phone, file_id?|bundle_id?, coupon? } -> order + how to pay
//           POST /api/store/pay                { order_id } -> payment page link (only when a gateway is enabled)
//           POST /api/pay/webhook/<provider>   gateway callback -> confirms the order automatically
//   ADMIN   (staff may use: store/catalog, store/reply, store/pending, store/confirm; the rest is owner only)
//           GET  /api/admin/rf/store/settings         POST same: { methods, reply_tpl, reminder_tpl, gateway, stamp_mode }
//           GET  /api/admin/rf/store/catalog          files + codes + prices + bundles + coupons
//           POST /api/admin/rf/store/file-code        { file_id, code|null }
//           POST /api/admin/rf/store/bundle           { id?, title, price, file_ids[], active } ; POST .../bundle/delete { id }
//           POST /api/admin/rf/store/coupon           { code, kind, value, max_uses?, expires_at?, note? } ; POST .../coupon/toggle { code, active }
//           GET  /api/admin/rf/store/reply?order_id   payment-instructions message for the customer
//           GET  /api/admin/rf/store/pending          orders waiting for payment too long + reminder text
//           POST /api/admin/rf/store/confirm          { order_id, method, ref? } -> pays + delivers + returns the delivery message
// Gateway secrets live ONLY in Worker secrets (env), never in the database. See stProviders.
// =====================================================================
const ST_CODE_RE = /^[A-Za-z0-9._-]{2,64}$/;
const ST_COUPON_RE = /^[A-Z0-9_-]{2,24}$/;
const ST_MAX = 10000000;
const ST_DEFAULTS = {
  methods: [
    { id: 'bank', label: 'تحويل بنكي', account: '', holder: '', enabled: false },
    { id: 'stc_pay', label: 'STC Pay', account: '', holder: '', enabled: false },
  ],
  reply_tpl:
    'أهلاً {name} 🌿\nطلبك رقم {order}\nالملف: {item}\nالمبلغ: {amount} ر.س{discount}\n\n{methods}\n\nبعد التحويل أرسل صورة الإيصال هنا برقم الطلب، ويصلك الملف في غرفتك فوراً.',
  reminder_tpl: 'أهلاً {name} 🌿\nطلبك رقم {order} ({item}) بانتظار التحويل. إن احتجت أي مساعدة نحن موجودون، وإن غيّرت رأيك أخبرنا ونقفله لك.',
  deliver_tpl: 'تم استلام الدفع ✅\nطلبك رقم {order}\nالملف: {item}\nأصبح الآن في غرفتك الخاصة، ادخل بالرقم السري وحمّله. شكراً لثقتك في أنجلومانيا.',
  gateway: { provider: '', enabled: false },
  stamp_mode: 'off',
};
let stReady = null;

EXT_ENSURE.push(async (env) => {
  if (!stReady) {
    stReady = (async () => {
      const col = async (tbl, name, ddl) => {
        const r = await env.DB.prepare(`PRAGMA table_info(${tbl})`).all();
        if (!(r.results || []).some((c) => c.name === name)) {
          try { await env.DB.prepare(`ALTER TABLE ${tbl} ADD COLUMN ${name} ${ddl}`).run(); } catch (e) { /* parallel request added it */ }
        }
      };
      await col('files', 'code', 'TEXT');
      for (const s of [
        'CREATE TABLE IF NOT EXISTS store_settings (k TEXT PRIMARY KEY, v TEXT NOT NULL)',
        'CREATE TABLE IF NOT EXISTS bundles (id TEXT PRIMARY KEY, title TEXT NOT NULL, price INTEGER, active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL)',
        'CREATE TABLE IF NOT EXISTS bundle_items (bundle_id TEXT NOT NULL, file_id TEXT NOT NULL, PRIMARY KEY (bundle_id, file_id))',
        `CREATE TABLE IF NOT EXISTS coupons (code TEXT PRIMARY KEY, kind TEXT NOT NULL, value INTEGER NOT NULL, max_uses INTEGER, used INTEGER NOT NULL DEFAULT 0,
           expires_at INTEGER, active INTEGER NOT NULL DEFAULT 1, note TEXT, created_at INTEGER NOT NULL)`,
        `CREATE TABLE IF NOT EXISTS pay_intents (id TEXT PRIMARY KEY, order_id TEXT NOT NULL, provider TEXT NOT NULL, ext_ref TEXT, amount INTEGER NOT NULL,
           status TEXT NOT NULL DEFAULT 'created', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
        'CREATE INDEX IF NOT EXISTS idx_intent_order ON pay_intents(order_id)',
        'CREATE UNIQUE INDEX IF NOT EXISTS ux_files_code ON files(code) WHERE code IS NOT NULL',
      ]) await env.DB.prepare(s).run();
      await col('orders', 'bundle_id', 'TEXT');
      await col('orders', 'coupon', 'TEXT');
      await col('orders', 'discount', 'INTEGER');
      await col('orders', 'pay_method', 'TEXT');
    })().catch((e) => { stReady = null; throw e; });
  }
  return stReady;
});

// ---------- settings ----------
async function stSettings(env) {
  const r = await env.DB.prepare('SELECT k, v FROM store_settings').all();
  const out = JSON.parse(JSON.stringify(ST_DEFAULTS));
  for (const row of r.results || []) { try { out[row.k] = JSON.parse(row.v); } catch (e) { /* keep default */ } }
  return out;
}
async function stSet(env, k, v) {
  await env.DB.prepare('INSERT INTO store_settings (k, v) VALUES (?1, ?2) ON CONFLICT(k) DO UPDATE SET v = excluded.v').bind(k, JSON.stringify(v)).run();
}
const stMethodsText = (S) => {
  const on = (S.methods || []).filter((m) => m && m.enabled && m.account);
  if (!on.length) return 'هنبعتلك بيانات التحويل في رسالة منفصلة.';
  return 'طرق الدفع:\n' + on.map((m) => `• ${m.label}: ${m.account}${m.holder ? ' (' + m.holder + ')' : ''}`).join('\n');
};
const stFill = (tpl, o) => String(tpl).replace(/\{(\w+)\}/g, (_, k) => (o[k] != null ? String(o[k]) : ''));

// ---------- items / price / coupon ----------
async function stItems(env, fileId, bundleId) {
  if (bundleId) {
    const b = await env.DB.prepare('SELECT id, title, price, active FROM bundles WHERE id = ?1').bind(bundleId).first();
    if (!b || !b.active) return { err: 'الباقة غير موجودة أو غير مفعّلة.' };
    const r = await env.DB.prepare(
      'SELECT f.id, f.title, f.default_days, f.active, f.price FROM bundle_items i JOIN files f ON f.id = i.file_id WHERE i.bundle_id = ?1'
    ).bind(bundleId).all();
    const items = (r.results || []).filter((f) => f.active);
    if (!items.length) return { err: 'الباقة فارغة.' };
    return { bundle: true, title: b.title, price: b.price, items };
  }
  if (fileId) {
    const f = await env.DB.prepare('SELECT id, title, default_days, active, price, kind FROM files WHERE id = ?1').bind(fileId).first();
    if (!f || !f.active) return { err: 'الملف غير موجود أو غير مفعّل.' };
    return { bundle: false, title: f.title, price: f.kind === 'free' ? 0 : f.price, items: [f] };
  }
  return { err: 'حدد الملف أو الباقة.' };
}
async function stCoupon(env, raw, subtotal) {
  const code = String(raw || '').trim().toUpperCase();
  if (!ST_COUPON_RE.test(code)) return { err: 'الكود غير صحيح.' };
  const c = await env.DB.prepare('SELECT * FROM coupons WHERE code = ?1').bind(code).first();
  if (!c || !c.active) return { err: 'الكود غير صحيح.' };
  if (c.expires_at && c.expires_at < now()) return { err: 'انتهت صلاحية الكود.' };
  if (c.max_uses != null && c.used >= c.max_uses) return { err: 'تم استخدام الكود بالحد الأقصى.' };
  const d = c.kind === 'percent' ? Math.floor((subtotal * c.value) / 100) : Math.min(c.value, subtotal);
  return { code, discount: Math.max(0, Math.min(d, subtotal)) };
}
const stId = (v) => (typeof v === 'string' && /^[a-f0-9]{24}$/.test(v) ? v : null);

// ---------- the one place that turns a paid order into delivered files ----------
// by: 'admin' | 'staff:NAME' | 'gateway:paymob'. Idempotent per order (unique payment index).
async function stConfirm(env, orderId, method, ref, by, opts) {
  opts = opts || {};
  const o = await env.DB.prepare('SELECT * FROM orders WHERE id = ?1').bind(orderId).first();
  if (!o) return { err: 'الطلب غير موجود.', code: 404 };
  if (o.status === 'cancelled') return { err: 'الطلب ملغي.', code: 409 };
  const dup = await env.DB.prepare("SELECT id FROM payments WHERE order_id = ?1 AND status != 'refunded' LIMIT 1").bind(orderId).first();
  if (dup || o.status === 'delivered') return { err: 'هذا الطلب مدفوع ومُسلَّم بالفعل.', code: 409, already: true };
  if (!o.file_id && !o.bundle_id) return { err: 'الطلب غير مرتبط بملف أو باقة. اربطه من تبويب الطلبات أولاً.', code: 409 };
  if (!o.user_id && !o.phone) return { err: 'لا يوجد رقم هاتف للمعلم في الطلب.', code: 409 };
  let uid = o.user_id;
  if (!uid) {
    const u = await env.DB.prepare('SELECT id FROM users WHERE phone = ?1').bind(o.phone).first();
    uid = u ? u.id : null;
  }
  if (!uid) return { err: 'المعلم غير مسجَّل بهذا الرقم. اطلب منه التسجيل في الموقع أولاً ثم أعد التأكيد.', code: 409, need_user: true };

  const it = await stItems(env, o.file_id, o.bundle_id);
  if (it.err) return { err: it.err, code: 409 };
  if (it.price == null) return { err: 'لم يُحدَّد سعر لهذا الملف. حدده من تبويب المتجر.', code: 409 };
  let amount = it.price, discount = 0, coupon = null;
  if (opts.amount != null) { amount = Math.max(0, Math.round(Number(opts.amount)) || 0); discount = Math.max(0, it.price - amount); }
  else if (o.coupon) {
    const c = await stCoupon(env, o.coupon, it.price);
    if (!c.err) { discount = c.discount; coupon = c.code; amount = it.price - discount; }
  }
  const meth = amount === 0 ? 'free' : (CM_METHODS.includes(method) && method !== 'free' ? method : null);
  if (!meth) return { err: 'اختر طريقة الدفع.', code: 400 };

  const t = now();
  let first = null;
  for (const f of it.items) {
    const exp = f.default_days ? t + f.default_days * DAY : null;
    const g = await grantEnt(env, uid, f.id, exp, 'order', null, orderId, by);
    if (!first) first = g.id;
  }
  const pid = randHex(12);
  const stmts = [
    env.DB.prepare(
      `INSERT INTO payments (id, ts, order_id, user_id, file_id, ent_id, amount, method, ref, note, status, refunded_amount, refunded_at, "by")
       VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,'paid',0,NULL,?11)`
    ).bind(pid, t, orderId, uid, it.bundle ? null : it.items[0].id, first, amount, meth, ref ? String(ref).slice(0, 80) : null, coupon ? 'كود ' + coupon : null, by),
    env.DB.prepare("UPDATE orders SET status = 'delivered', amount = ?1, discount = ?2, user_id = ?3, pay_method = ?4, updated_at = ?5, handled_by = COALESCE(handled_by, ?6) WHERE id = ?7")
      .bind(amount, discount, uid, meth, t, by, orderId),
  ];
  if (coupon) stmts.push(env.DB.prepare('UPDATE coupons SET used = used + 1 WHERE code = ?1').bind(coupon));
  await env.DB.batch(stmts);
  try { await audit(env, 'st_confirm', `${orderId}:${amount}:${meth}`); } catch (e) { /* non-fatal */ }
  const S = await stSettings(env);
  const text = stFill(S.deliver_tpl, { name: o.name || '', order: orderId, item: it.title, amount });
  return { ok: true, amount, discount, payment_id: pid, title: it.title, count: it.items.length, text, phone: o.phone };
}

// ---------- gateway adapters ----------
// A provider = { env: [secret names], create(env, order, amount, S) -> {url, ext_ref}, verify(env, req, url) -> {ok, order_id, paid, amount, ext_ref} }.
// UNTESTED against the live gateway (needs the merchant's keys) — covered only by local signature tests.
const stHex = (buf) => [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, '0')).join('');
async function stHmac512(secret, msg) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-512' }, false, ['sign']);
  return stHex(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(msg)));
}
const stGet = (o, p) => p.split('.').reduce((a, k) => (a == null ? a : a[k]), o);
const ST_PAYMOB_FIELDS = ['amount_cents', 'created_at', 'currency', 'error_occured', 'has_parent_transaction', 'id', 'integration_id', 'is_3d_secure', 'is_auth', 'is_capture', 'is_refunded', 'is_standalone_payment', 'is_voided', 'order.id', 'owner', 'pending', 'source_data.pan', 'source_data.sub_type', 'source_data.type', 'success'];
const stProviders = {
  paymob: {
    env: ['PAYMOB_API_KEY', 'PAYMOB_INTEGRATION_ID', 'PAYMOB_IFRAME_ID', 'PAYMOB_HMAC'],
    async create(env, order, amount) {
      const post = async (u, body) => {
        const r = await fetch('https://accept.paymob.com/api' + u, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        if (!r.ok) throw new Error('paymob ' + u + ' ' + r.status);
        return r.json();
      };
      const a = await post('/auth/tokens', { api_key: env.PAYMOB_API_KEY });
      const cents = amount * 100;
      const od = await post('/ecommerce/orders', { auth_token: a.token, delivery_needed: false, amount_cents: cents, currency: 'SAR', merchant_order_id: order.id, items: [] });
      const nm = String(order.name || 'Teacher').split(' ');
      const pk = await post('/acceptance/payment_keys', {
        auth_token: a.token, amount_cents: cents, expiration: 3600, order_id: od.id, currency: 'SAR', integration_id: Number(env.PAYMOB_INTEGRATION_ID),
        billing_data: { first_name: nm[0] || 'NA', last_name: nm.slice(1).join(' ') || 'NA', email: 'na@na.com', phone_number: order.phone || 'NA', apartment: 'NA', floor: 'NA', street: 'NA', building: 'NA', shipping_method: 'NA', postal_code: 'NA', city: 'NA', country: 'EG', state: 'NA' },
      });
      return { url: `https://accept.paymob.com/api/acceptance/iframes/${env.PAYMOB_IFRAME_ID}?payment_token=${pk.token}`, ext_ref: String(od.id) };
    },
    async verify(env, req, url) {
      const h = url.searchParams.get('hmac') || '';
      let b; try { b = await req.json(); } catch (e) { return { ok: false }; }
      const obj = b && b.obj;
      if (!obj || typeof obj !== 'object') return { ok: false };
      const msg = ST_PAYMOB_FIELDS.map((p) => { const v = stGet(obj, p); return v == null ? '' : String(v); }).join('');
      const calc = await stHmac512(env.PAYMOB_HMAC, msg);
      if (!h || !safeEq(calc, h.toLowerCase())) return { ok: false };
      return { ok: true, paid: obj.success === true && obj.pending !== true && obj.is_refunded !== true && obj.is_voided !== true, order_id: stGet(obj, 'order.merchant_order_id'), amount: Math.round(Number(obj.amount_cents) / 100), ext_ref: String(stGet(obj, 'order.id') || '') };
    },
  },
};
const stProviderReady = (env, name) => !!stProviders[name] && stProviders[name].env.every((k) => typeof env[k] === 'string' && env[k]);

// ---------- helpers for public order ----------
async function stOrderView(env, o) {
  const it = await stItems(env, o.file_id, o.bundle_id);
  const S = await stSettings(env);
  const due = o.amount != null ? o.amount : it.price;
  return {
    order_id: o.id, item: it.title || o.need, amount: due,
    methods: (S.methods || []).filter((m) => m.enabled && m.account).map((m) => ({ id: m.id, label: m.label, account: m.account, holder: m.holder })),
    gateway: !!(S.gateway && S.gateway.enabled && stProviderReady(env, S.gateway.provider)),
  };
}

EXT_PUBLIC.push(async (req, env, path, url) => {
  const m = req.method;
  if (path === '/api/store/catalog' && m === 'GET') {
    const f = await env.DB.prepare("SELECT id, code, title, category, price FROM files WHERE active = 1 AND kind = 'paid' AND code IS NOT NULL ORDER BY created_at DESC LIMIT 1000").all();
    const b = await env.DB.prepare('SELECT id, title, price FROM bundles WHERE active = 1 ORDER BY created_at DESC LIMIT 100').all();
    const it = await env.DB.prepare('SELECT i.bundle_id, f.code FROM bundle_items i JOIN files f ON f.id = i.file_id WHERE f.active = 1 AND f.code IS NOT NULL').all();
    const by = {};
    for (const r of it.results || []) (by[r.bundle_id] = by[r.bundle_id] || []).push(r.code);
    const res = reply(req, { ok: true, files: f.results || [], bundles: (b.results || []).map((x) => ({ ...x, codes: by[x.id] || [] })) });
    res.headers.set('Cache-Control', 'public, max-age=60');
    return res;
  }
  if (path === '/api/store/coupon' && m === 'POST') {
    if (!(await rate(env, 'cpn:' + ip(req), 30, 3600))) return fail(req, 'محاولات كثيرة، جرّب بعد قليل.', 429);
    const b = await rj(req);
    if (!b) return fail(req, 'طلب غير صالح.');
    const it = await stItems(env, stId(b.file_id), stId(b.bundle_id));
    if (it.err) return fail(req, it.err);
    if (it.price == null) return fail(req, 'السعر على واتساب، لا يمكن تطبيق الكود الآن.');
    const c = await stCoupon(env, b.code, it.price);
    if (c.err) return fail(req, c.err);
    return reply(req, { ok: true, code: c.code, price: it.price, discount: c.discount, final: it.price - c.discount });
  }
  if (path === '/api/store/order' && m === 'POST') {
    if (!(await rate(env, 'sto:' + ip(req), 10, 3600))) return fail(req, 'محاولات كثيرة، جرّب بعد قليل.', 429);
    const b = await rj(req);
    if (!b) return fail(req, 'طلب غير صالح.');
    const fileId = stId(b.file_id), bundleId = stId(b.bundle_id);
    const it = await stItems(env, fileId, bundleId);
    if (it.err) return fail(req, it.err);
    const cp = cleanPhone(b.phone);
    if (cp.err) return fail(req, cp.err);
    const name = cleanText(b.name, 80);
    if (!name) return fail(req, 'اكتب اسمك.');
    let amount = it.price, discount = 0, coupon = null;
    if (b.coupon && it.price != null) {
      const c = await stCoupon(env, b.coupon, it.price);
      if (c.err) return fail(req, c.err);
      discount = c.discount; coupon = c.code; amount = it.price - discount;
    }
    const id = await ordInsert(env, { name, phone: cp.phone, kind: 'teacher', stage: null, grade: null, track: null, need: it.title.slice(0, 300), file_id: bundleId ? null : fileId, amount: null }, null);
    if (!id) return fail(req, 'تعذّر تسجيل الطلب، جرّب مرة أخرى.', 503);
    await env.DB.prepare("UPDATE orders SET bundle_id = ?1, coupon = ?2, discount = ?3, status = 'awaiting_payment' WHERE id = ?4").bind(bundleId, coupon, discount || null, id).run();
    const o = await env.DB.prepare('SELECT * FROM orders WHERE id = ?1').bind(id).first();
    const v = await stOrderView(env, { ...o, amount });
    return reply(req, { ok: true, ...v, priced: amount != null });
  }
  if (path === '/api/store/pay' && m === 'POST') {
    if (!(await rate(env, 'pay:' + ip(req), 10, 3600))) return fail(req, 'محاولات كثيرة، جرّب بعد قليل.', 429);
    const b = await rj(req);
    const oid = b && typeof b.order_id === 'string' && /^ANG-\d{4}-\d{4,}$/.test(b.order_id) ? b.order_id : null;
    if (!oid) return fail(req, 'رقم الطلب غير صحيح.');
    const S = await stSettings(env);
    const pv = S.gateway && S.gateway.enabled ? S.gateway.provider : '';
    if (!stProviderReady(env, pv)) return fail(req, 'الدفع الإلكتروني غير متاح الآن، حوّل على الأرقام المرسلة لك.', 503);
    const o = await env.DB.prepare('SELECT * FROM orders WHERE id = ?1').bind(oid).first();
    if (!o || !['new', 'awaiting_payment'].includes(o.status)) return fail(req, 'الطلب غير متاح للدفع.', 409);
    const it = await stItems(env, o.file_id, o.bundle_id);
    if (it.err || it.price == null) return fail(req, 'لا يمكن الدفع الإلكتروني لهذا الطلب.', 409);
    const amount = o.coupon ? it.price - ((await stCoupon(env, o.coupon, it.price)).discount || 0) : it.price;
    if (amount < 1) return fail(req, 'تواصل معنا لإتمام الطلب.', 409);
    try {
      const r = await stProviders[pv].create(env, o, amount, S);
      await env.DB.prepare('INSERT INTO pay_intents (id, order_id, provider, ext_ref, amount, status, created_at, updated_at) VALUES (?1,?2,?3,?4,?5,\'created\',?6,?6)').bind(randHex(12), oid, pv, r.ext_ref || null, amount, now()).run();
      return reply(req, { ok: true, url: r.url });
    } catch (e) { return fail(req, 'تعذّر فتح صفحة الدفع، جرّب مرة أخرى أو حوّل يدوياً.', 502); }
  }
  const wh = /^\/api\/pay\/webhook\/([a-z]{3,20})$/.exec(path);
  if (wh && m === 'POST') {
    const pv = wh[1];
    if (!stProviderReady(env, pv)) return fail(req, 'غير مفعّل.', 404);
    const v = await stProviders[pv].verify(env, req, url);
    if (!v.ok) return fail(req, 'توقيع غير صالح.', 401);
    if (!v.paid || !v.order_id) return reply(req, { ok: true, ignored: true });
    const o = await env.DB.prepare('SELECT * FROM orders WHERE id = ?1').bind(v.order_id).first();
    if (!o) return reply(req, { ok: true, ignored: true });
    const it = await stItems(env, o.file_id, o.bundle_id);
    const due = it.err || it.price == null ? null : (o.coupon ? it.price - ((await stCoupon(env, o.coupon, it.price)).discount || 0) : it.price);
    await env.DB.prepare("UPDATE pay_intents SET status = ?1, updated_at = ?2 WHERE order_id = ?3 AND provider = ?4").bind(due === v.amount ? 'paid' : 'mismatch', now(), o.id, pv).run();
    if (due !== v.amount) { try { await audit(env, 'st_amount_mismatch', `${o.id}:${v.amount}:${due}`); } catch (e) { /* */ } return reply(req, { ok: true, held: true }); }
    const r = await stConfirm(env, o.id, 'other', pv + ':' + v.ext_ref, 'gateway:' + pv);
    return reply(req, { ok: true, confirmed: !!r.ok, already: !!r.already, need_user: !!r.need_user });
  }
  return null;
});

// ---------- admin ----------
const stOwner = (ctx) => ctx && ctx.role === 'owner';
EXT_ADMIN.push(async (req, env, path, url, ctx) => {
  if (!path.startsWith('/api/admin/rf/store/')) return null;
  const m = req.method, by = (ctx && ctx.by) || 'admin';
  const sub = path.slice('/api/admin/rf/store/'.length);

  if (sub === 'catalog' && m === 'GET') {
    const [f, b, bi, c] = await Promise.all([
      env.DB.prepare("SELECT id, code, title, kind, price, category, active FROM files ORDER BY created_at DESC LIMIT 2000").all(),
      env.DB.prepare('SELECT id, title, price, active FROM bundles ORDER BY created_at DESC').all(),
      env.DB.prepare('SELECT bundle_id, file_id FROM bundle_items').all(),
      stOwner(ctx) ? env.DB.prepare('SELECT * FROM coupons ORDER BY created_at DESC LIMIT 200').all() : Promise.resolve({ results: [] }),
    ]);
    const by2 = {};
    for (const r of bi.results || []) (by2[r.bundle_id] = by2[r.bundle_id] || []).push(r.file_id);
    return reply(req, { ok: true, files: f.results || [], bundles: (b.results || []).map((x) => ({ ...x, file_ids: by2[x.id] || [] })), coupons: c.results || [] });
  }

  if (sub === 'reply' && m === 'GET') {
    const oid = url.searchParams.get('order_id') || '';
    const o = /^ANG-\d{4}-\d{4,}$/.test(oid) ? await env.DB.prepare('SELECT * FROM orders WHERE id = ?1').bind(oid).first() : null;
    if (!o) return fail(req, 'الطلب غير موجود.', 404);
    const it = await stItems(env, o.file_id, o.bundle_id);
    const S = await stSettings(env);
    let amount = it.price, disc = '';
    if (o.coupon && it.price != null) { const c = await stCoupon(env, o.coupon, it.price); if (!c.err) { amount = it.price - c.discount; disc = ` (بعد خصم ${c.discount} ر.س بالكود ${c.code})`; } }
    if (it.err || amount == null) return fail(req, 'حدد سعر الملف أولاً من تبويب المتجر.', 409);
    const text = stFill(S.reply_tpl, { name: o.name || '', order: o.id, item: it.title, amount, discount: disc, methods: stMethodsText(S) });
    return reply(req, { ok: true, text, phone: o.phone });
  }

  if (sub === 'pending' && m === 'GET') {
    const hours = toInt(url.searchParams.get('hours') || '24', 1, 720) || 24;
    const r = await env.DB.prepare(
      "SELECT id, name, phone, need, created_at, file_id, bundle_id FROM orders WHERE status IN ('new','awaiting_payment') AND created_at < ?1 ORDER BY created_at ASC LIMIT 100"
    ).bind(now() - hours * 3600).all();
    const S = await stSettings(env);
    const rows = (r.results || []).map((o) => ({ ...o, age_h: Math.floor((now() - o.created_at) / 3600), text: stFill(S.reminder_tpl, { name: o.name || '', order: o.id, item: o.need || '' }) }));
    return reply(req, { ok: true, orders: rows });
  }

  if (sub === 'confirm' && m === 'POST') {
    const b = await rj(req);
    const oid = b && typeof b.order_id === 'string' && /^ANG-\d{4}-\d{4,}$/.test(b.order_id) ? b.order_id : null;
    if (!oid) return fail(req, 'رقم الطلب غير صحيح.');
    const r = await stConfirm(env, oid, b.method, cleanText(b.ref, 80), by);
    if (r.err) return reply(req, { ok: false, error: r.err, need_user: !!r.need_user, already: !!r.already }, r.code || 400);
    return reply(req, r);
  }

  // ---- everything below is owner only ----
  if (!stOwner(ctx)) return fail(req, 'غير مصرّح لك بهذا الإجراء.', 403);

  if (sub === 'settings' && m === 'GET') return reply(req, { ok: true, settings: await stSettings(env), gateways: Object.keys(stProviders).map((k) => ({ id: k, ready: stProviderReady(env, k), needs: stProviders[k].env })) });
  if (sub === 'settings' && m === 'POST') {
    const b = await rj(req);
    if (!b) return fail(req, 'طلب غير صالح.');
    if ('methods' in b) {
      if (!Array.isArray(b.methods) || b.methods.length > 8) return fail(req, 'طرق الدفع غير صالحة.');
      const ms = [];
      for (const x of b.methods) {
        if (!x || !CM_METHODS.includes(x.id) || x.id === 'free') return fail(req, 'طريقة دفع غير صحيحة.');
        ms.push({ id: x.id, label: cleanText(x.label, 40) || CM_METHOD_AR[x.id], account: cleanText(x.account, 80), holder: cleanText(x.holder, 60), enabled: x.enabled === true });
      }
      await stSet(env, 'methods', ms);
    }
    for (const k of ['reply_tpl', 'reminder_tpl', 'deliver_tpl']) if (k in b) { const s = typeof b[k] === 'string' ? b[k].slice(0, 800) : ''; if (!s.trim()) return fail(req, 'النص فارغ.'); await stSet(env, k, s); }
    if ('gateway' in b) {
      const g = b.gateway || {};
      const pv = typeof g.provider === 'string' && (g.provider === '' || stProviders[g.provider]) ? g.provider : null;
      if (pv == null) return fail(req, 'بوابة غير معروفة.');
      if (g.enabled === true && !stProviderReady(env, pv)) return fail(req, 'مفاتيح البوابة غير مضافة في الأسرار بعد.', 409);
      await stSet(env, 'gateway', { provider: pv, enabled: g.enabled === true });
    }
    if ('stamp_mode' in b) { if (!['off', 'worker'].includes(b.stamp_mode)) return fail(req, 'وضع الختم غير صحيح.'); await stSet(env, 'stamp_mode', b.stamp_mode); }
    return reply(req, { ok: true });
  }

  if (sub === 'file-code' && m === 'POST') {
    const b = await rj(req);
    const fid = b && stId(b.file_id);
    if (!fid) return fail(req, 'الملف غير صحيح.');
    let code = null;
    if (b.code != null && b.code !== '') { code = String(b.code).trim(); if (!ST_CODE_RE.test(code)) return fail(req, 'الرمز: حروف لاتينية وأرقام فقط.'); }
    try { await env.DB.prepare('UPDATE files SET code = ?1 WHERE id = ?2').bind(code, fid).run(); }
    catch (e) { return fail(req, 'هذا الرمز مستخدم لملف آخر.', 409); }
    return reply(req, { ok: true });
  }

  if (sub === 'bundle' && m === 'POST') {
    const b = await rj(req);
    if (!b) return fail(req, 'طلب غير صالح.');
    const title = cleanText(b.title, 100);
    if (!title) return fail(req, 'اكتب اسم الباقة.');
    const price = b.price == null || b.price === '' ? null : toInt(b.price, 0, ST_MAX);
    if (b.price != null && b.price !== '' && price == null) return fail(req, 'السعر غير صحيح.');
    const ids = Array.isArray(b.file_ids) ? [...new Set(b.file_ids.filter((x) => stId(x)))] : [];
    if (!ids.length || ids.length > 60) return fail(req, 'اختر من ١ إلى ٦٠ ملفاً.');
    const id = stId(b.id) || randHex(12);
    const ex = await env.DB.prepare('SELECT id FROM bundles WHERE id = ?1').bind(id).first();
    const st = [];
    if (ex) st.push(env.DB.prepare('UPDATE bundles SET title = ?1, price = ?2, active = ?3 WHERE id = ?4').bind(title, price, b.active === false ? 0 : 1, id));
    else st.push(env.DB.prepare('INSERT INTO bundles (id, title, price, active, created_at) VALUES (?1,?2,?3,1,?4)').bind(id, title, price, now()));
    st.push(env.DB.prepare('DELETE FROM bundle_items WHERE bundle_id = ?1').bind(id));
    for (const f of ids) st.push(env.DB.prepare('INSERT INTO bundle_items (bundle_id, file_id) VALUES (?1,?2)').bind(id, f));
    await env.DB.batch(st);
    return reply(req, { ok: true, id });
  }
  if (sub === 'bundle/delete' && m === 'POST') {
    const b = await rj(req);
    const id = b && stId(b.id);
    if (!id) return fail(req, 'الباقة غير صحيحة.');
    await env.DB.batch([env.DB.prepare('DELETE FROM bundle_items WHERE bundle_id = ?1').bind(id), env.DB.prepare('DELETE FROM bundles WHERE id = ?1').bind(id)]);
    return reply(req, { ok: true });
  }

  if (sub === 'coupon' && m === 'POST') {
    const b = await rj(req);
    if (!b) return fail(req, 'طلب غير صالح.');
    const code = String(b.code || '').trim().toUpperCase();
    if (!ST_COUPON_RE.test(code)) return fail(req, 'الكود: حروف لاتينية كبيرة وأرقام و - فقط (٢ إلى ٢٤).');
    if (!['percent', 'amount'].includes(b.kind)) return fail(req, 'نوع الخصم غير صحيح.');
    const value = toInt(b.value, 1, b.kind === 'percent' ? 100 : ST_MAX);
    if (value == null) return fail(req, 'قيمة الخصم غير صحيحة.');
    const maxUses = b.max_uses == null || b.max_uses === '' ? null : toInt(b.max_uses, 1, 1000000);
    if (b.max_uses != null && b.max_uses !== '' && maxUses == null) return fail(req, 'عدد مرات الاستخدام غير صحيح.');
    const exp = b.expires_at == null || b.expires_at === '' ? null : toInt(b.expires_at, now(), now() + 3650 * DAY);
    if (b.expires_at != null && b.expires_at !== '' && exp == null) return fail(req, 'تاريخ الانتهاء غير صحيح.');
    try {
      await env.DB.prepare('INSERT INTO coupons (code, kind, value, max_uses, used, expires_at, active, note, created_at) VALUES (?1,?2,?3,?4,0,?5,1,?6,?7)')
        .bind(code, b.kind, value, maxUses, exp, cleanText(b.note, 100) || null, now()).run();
    } catch (e) { return fail(req, 'هذا الكود موجود.', 409); }
    return reply(req, { ok: true, code });
  }
  if (sub === 'coupon/toggle' && m === 'POST') {
    const b = await rj(req);
    const code = b && String(b.code || '').toUpperCase();
    if (!code || !ST_COUPON_RE.test(code)) return fail(req, 'الكود غير صحيح.');
    await env.DB.prepare('UPDATE coupons SET active = ?1 WHERE code = ?2').bind(b.active === true ? 1 : 0, code).run();
    return reply(req, { ok: true });
  }
  return null;
});
