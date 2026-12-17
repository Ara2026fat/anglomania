// =====================================================================
// ext-reviews.js — «كبسولة» review slots for the Saudi curriculum. Prefix: rv.
// One slot per grade (1–12) per term (1–2) = 24 products, each with a fixed code KP-G01-T1 … KP-G12-T2.
// A slot becomes sellable when a paid PDF is attached to it (files.code = slot code) and a price is set.
//   PUBLIC GET  /api/store/reviews                 -> slots (code, grade, term, book, ready, price, salla)
//   ADMIN  GET  /api/admin/rf/store/slots          -> slots + uploaded files not yet attached
//          POST /api/admin/rf/store/slot           { code, file_id|null, salla_url|null }   (owner)
// =====================================================================
const RV_BOOKS = [
  [1, 'We Can! 1', 'الصف الأول الابتدائي'], [2, 'We Can! 2', 'الصف الثاني الابتدائي'], [3, 'We Can! 3', 'الصف الثالث الابتدائي'],
  [4, 'Top Goal 1', 'الصف الرابع الابتدائي'], [5, 'Top Goal 2', 'الصف الخامس الابتدائي'], [6, 'Top Goal 3', 'الصف السادس الابتدائي'],
  [7, 'Super Goal 1', 'الصف الأول المتوسط'], [8, 'Super Goal 2', 'الصف الثاني المتوسط'], [9, 'Super Goal 3', 'الصف الثالث المتوسط'],
  [10, 'Mega Goal 1', 'الصف الأول الثانوي'], [11, 'Mega Goal 2', 'الصف الثاني الثانوي'], [12, 'Mega Goal 2', 'الصف الثالث الثانوي'],
];
const RV_TERMS = [[1, 'الفصل الأول'], [2, 'الفصل الثاني']];
const rvCode = (g, t) => 'KP-G' + String(g).padStart(2, '0') + '-T' + t;
let rvReady = null;

EXT_ENSURE.push(async (env) => {
  if (!rvReady) {
    rvReady = (async () => {
      await env.DB.prepare(`CREATE TABLE IF NOT EXISTS review_slots (
        code TEXT PRIMARY KEY, grade INTEGER NOT NULL, term INTEGER NOT NULL, book TEXT NOT NULL,
        title_ar TEXT NOT NULL, title_en TEXT NOT NULL, salla_url TEXT)`).run();
      const st = [];
      for (const [g, book, gar] of RV_BOOKS) for (const [t, tar] of RV_TERMS) {
        st.push(env.DB.prepare('INSERT OR IGNORE INTO review_slots (code, grade, term, book, title_ar, title_en) VALUES (?1,?2,?3,?4,?5,?6)')
          .bind(rvCode(g, t), g, t, book, `كبسولة · ${gar} · ${tar}`, `Kapsulat · Grade ${g} · Term ${t}`));
      }
      await env.DB.batch(st);
    })().catch((e) => { rvReady = null; throw e; });
  }
  await rvReady;
});

async function rvList(env) {
  const r = await env.DB.prepare(
    `SELECT s.code, s.grade, s.term, s.book, s.title_ar, s.title_en, s.salla_url, f.id AS file_id, f.price, f.active, f.title AS file_title
       FROM review_slots s LEFT JOIN files f ON UPPER(f.code) = UPPER(s.code) ORDER BY s.grade, s.term`).all();
  return (r.results || []).map((x) => ({ ...x, ready: !!(x.file_id && x.active === 1 && x.price != null && x.price > 0) }));
}

EXT_PUBLIC.push(async (req, env, path) => {
  if (path !== '/api/store/reviews' || req.method !== 'GET') return null;
  const rows = await rvList(env);
  const res = reply(req, { ok: true, reviews: rows.map((x) => ({ code: x.code, grade: x.grade, term: x.term, book: x.book, ar: x.title_ar, en: x.title_en, ready: x.ready, price: x.ready ? x.price : null, salla: x.ready && x.salla_url ? x.salla_url : null })) });
  res.headers.set('Cache-Control', 'public, max-age=60');
  return res;
});

EXT_ADMIN.push(async (req, env, path, url, ctx) => {
  if (path !== '/api/admin/rf/store/slots' && path !== '/api/admin/rf/store/slot') return null;
  if (path.endsWith('/slots') && req.method === 'GET') {
    const free = await env.DB.prepare("SELECT id, title, price FROM files WHERE kind = 'paid' AND (code IS NULL OR code NOT LIKE 'KP-%') AND active = 1 ORDER BY created_at DESC LIMIT 500").all();
    return reply(req, { ok: true, slots: await rvList(env), files: free.results || [] });
  }
  if (path.endsWith('/slot') && req.method === 'POST') {
    if (!(ctx && ctx.role === 'owner')) return fail(req, 'غير مصرّح لك بهذا الإجراء.', 403);
    const b = await rj(req);
    const code = b && typeof b.code === 'string' ? b.code.toUpperCase() : '';
    const slot = await env.DB.prepare('SELECT code, title_ar FROM review_slots WHERE code = ?1').bind(code).first();
    if (!slot) return fail(req, 'الخانة غير موجودة.', 404);
    if ('salla_url' in b) {
      const u = b.salla_url == null || b.salla_url === '' ? null : String(b.salla_url).trim();
      if (u && !/^https:\/\/[^\s<>"']{4,300}$/.test(u)) return fail(req, 'رابط سلة يجب أن يبدأ بـ https://');
      await env.DB.prepare('UPDATE review_slots SET salla_url = ?1 WHERE code = ?2').bind(u, code).run();
    }
    if ('file_id' in b) {
      const stmts = [env.DB.prepare('UPDATE files SET code = NULL WHERE UPPER(code) = ?1').bind(code)];
      if (b.file_id) {
        const fid = typeof b.file_id === 'string' && /^[a-f0-9]{24}$/.test(b.file_id) ? b.file_id : null;
        const f = fid && await env.DB.prepare('SELECT id, kind FROM files WHERE id = ?1').bind(fid).first();
        if (!f) return fail(req, 'الملف غير موجود.', 404);
        if (f.kind !== 'paid') return fail(req, 'الملف يجب أن يكون من النوع المدفوع.', 409);
        stmts.push(env.DB.prepare('UPDATE files SET code = ?1, title = ?2 WHERE id = ?3').bind(code, slot.title_ar, fid));
      }
      await env.DB.batch(stmts);
    }
    return reply(req, { ok: true });
  }
  return null;
});
