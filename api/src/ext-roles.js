// =====================================================================
// ext-roles.js — staff accounts + permission gate (agent D)
// Hooks: EXT_ENSURE (tables), EXT_PRE (staff login), EXT_ADMIN.unshift (gate), EXT_ADMIN.push (whoami + owner-only team endpoints)
// All top-level identifiers are prefixed `rol`.
// =====================================================================
const ROL_STAFF_PERMS = ['orders', 'grant', 'teachers', 'files'];
const ROL_OWNER_PERMS = ['stats', 'sales', 'orders', 'grant', 'teachers', 'files', 'team', 'ops'];
const ROL_DENY = 'غير مصرّح لك بهذا الإجراء.';
const ROL_GENERIC = 'الاسم أو الرمز السري غير صحيح.';
const ROL_TTL = 12 * 3600;          // same as the owner session
const ROL_MAX_FAILS = 5;
const ROL_LOCK = 900;               // 15 min
const ROL_MAX_STAFF = 30;
const ROL_MAX_SESSIONS = 5;         // newest sessions kept per staff member

EXT_ENSURE.push(async (env) => {
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS admins (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       name TEXT UNIQUE NOT NULL,
       pin_hash TEXT, pin_salt TEXT,
       role TEXT NOT NULL DEFAULT 'staff',
       active INTEGER NOT NULL DEFAULT 1,
       created_at INTEGER, last_login INTEGER,
       fails INTEGER NOT NULL DEFAULT 0,
       locked_until INTEGER NOT NULL DEFAULT 0)`
  ).run();
  // admin_sessions is created outside core; make sure it exists, then add the two columns (guarded).
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS admin_sessions (token_hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)').run();
  const r = await env.DB.prepare('PRAGMA table_info(admin_sessions)').all();
  const have = new Set((r.results || []).map((c) => c.name));
  for (const [c, def] of [['admin_id', 'INTEGER'], ['role', 'TEXT']]) {
    if (!have.has(c)) {
      try { await env.DB.prepare(`ALTER TABLE admin_sessions ADD COLUMN ${c} ${def}`).run(); } catch (e) { /* parallel isolate added it */ }
    }
  }
});

// ---------- staff login (EXT_PRE) ----------
EXT_PRE.push(async (req, env, path) => {
  if (path !== '/api/admin/login' || req.method !== 'POST') return null;
  // peek at the body on a clone so the owner path (core) still reads the untouched original
  let b = null;
  try {
    const t = await req.clone().text();
    if (t.length > 8000) return null;
    b = JSON.parse(t);
  } catch (e) { return null; }
  if (!b || typeof b !== 'object' || Array.isArray(b) || b.name === undefined) return null; // owner path
  return await rolStaffLogin(req, env, b);
});

async function rolStaffLogin(req, env, b) {
  const nm = cleanText(typeof b.name === 'string' ? b.name : '', 40);
  const pin = typeof b.pin === 'string' ? b.pin : '';
  const key = nameKey(nm).slice(0, 40);
  // rate limits first: per IP and per name (same 429 whether or not the name exists)
  if (!(await rate(env, 'stf:ip:' + ip(req), 15, 900))) return locked(req, winLeft(900));
  if (!(await rate(env, 'stf:n:' + key, 5, 900))) return locked(req, winLeft(900));
  if (!nm || !/^\d{6}$/.test(pin)) { await dummyHash(); return fail(req, ROL_GENERIC, 401); }

  const rows = (await env.DB.prepare('SELECT id, name, pin_hash, pin_salt, active, locked_until FROM admins').all()).results || [];
  const a = rows.find((x) => nameKey(x.name) === nameKey(nm)) || null;
  // always burn one PBKDF2, existing or not (timing)
  const good = a ? await checkPin(pin, a.pin_hash, a.pin_salt) : (await dummyHash(), false);
  const t = now();
  if (a && a.locked_until > t) return locked(req, a.locked_until - t); // right or wrong PIN: refused while locked
  if (!a || !good || !a.active) {
    if (a) {
      await env.DB.prepare(
        `UPDATE admins SET locked_until = CASE WHEN fails + 1 >= ?1 THEN ?2 ELSE locked_until END,
                           fails = CASE WHEN fails + 1 >= ?1 THEN 0 ELSE fails + 1 END WHERE id = ?3`
      ).bind(ROL_MAX_FAILS, t + ROL_LOCK, a.id).run();
      const again = await env.DB.prepare('SELECT locked_until FROM admins WHERE id = ?1').bind(a.id).first();
      if (again && again.locked_until > t) { await audit(env, 'rol_staff_locked', 'admin:' + a.id); return locked(req, ROL_LOCK); }
    }
    return fail(req, ROL_GENERIC, 401);
  }
  const token = randToken();
  await env.DB.prepare('DELETE FROM admin_sessions WHERE expires_at < ?1').bind(t).run();
  await env.DB.prepare('INSERT INTO admin_sessions (token_hash, expires_at, admin_id, role) VALUES (?1, ?2, ?3, ?4)')
    .bind(await sha256(token), t + ROL_TTL, a.id, 'staff').run();
  await env.DB.prepare(
    `DELETE FROM admin_sessions WHERE admin_id = ?1 AND token_hash NOT IN
       (SELECT token_hash FROM admin_sessions WHERE admin_id = ?1 ORDER BY expires_at DESC LIMIT ?2)`
  ).bind(a.id, ROL_MAX_SESSIONS).run();
  await env.DB.prepare('UPDATE admins SET last_login = ?1, fails = 0, locked_until = 0 WHERE id = ?2').bind(t, a.id).run();
  await audit(env, 'rol_staff_login', 'admin:' + a.id);
  return reply(req, { ok: true, token, role: 'staff', perms: ROL_STAFF_PERMS, name: a.name });
}

// ---------- allow-list (staff) ----------
const ROL_GET = new Set(['files', 'teachers', 'orders', 'prices', 'whoami', 'followups', 'expiring', 'store/catalog', 'store/salla', 'store/slots', 'store/reply', 'store/pending'].map((s) => '/api/admin/rf/' + s));
const ROL_POST = new Set(['grant', 'sale', 'extend', 'order/status', 'order/link', 'order/create', 'store/confirm', 'store/salla/retry'].map((s) => '/api/admin/rf/' + s));
const ROL_GET_RE = [/^\/api\/admin\/rf\/room\/[A-Za-z0-9_-]{1,40}$/, /^\/api\/admin\/rf\/order\/[A-Za-z0-9_-]{1,40}$/];
function rolStaffMay(method, path) {
  if (method === 'GET') return ROL_GET.has(path) || ROL_GET_RE.some((r) => r.test(path));
  if (method === 'POST') return ROL_POST.has(path);
  return false; // PUT/DELETE/HEAD/anything else: never
}

async function rolSession(req, env) {
  const m = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.get('Authorization') || '');
  if (!m) return null;
  return await env.DB.prepare(
    `SELECT s.admin_id, s.role, a.name, a.active FROM admin_sessions s LEFT JOIN admins a ON a.id = s.admin_id
     WHERE s.token_hash = ?1 AND s.expires_at > ?2`
  ).bind(await sha256(m[1]), now()).first();
}

// the gate: runs FIRST (unshift) and mutates ctx so every later fragment sees by/role/perms
EXT_ADMIN.unshift(async (req, env, path, url, ctx) => {
  const s = await rolSession(req, env);
  if (!s) return fail(req, 'انتهت الجلسة، سجّل الدخول من جديد.', 401);
  const owner = s.admin_id == null && (s.role == null || s.role === 'owner');
  if (owner) {
    ctx.role = 'owner'; ctx.perms = ROL_OWNER_PERMS; ctx.by = 'admin'; ctx.admin_id = null;
    return null; // owner passes everything
  }
  // staff: must be a real, active staff row
  if (s.role !== 'staff' || s.admin_id == null || s.name == null || !s.active) return fail(req, 'انتهت الجلسة، سجّل الدخول من جديد.', 401);
  ctx.role = 'staff'; ctx.perms = ROL_STAFF_PERMS; ctx.admin_id = s.admin_id;
  ctx.by = 'staff:' + cleanText(s.name, 40);
  if (!rolStaffMay(req.method, path)) return fail(req, ROL_DENY, 403);
  return null;
});

// ---------- whoami + owner-only team endpoints ----------
const rolIsOwner = (ctx) => ctx && ctx.role === 'owner';
EXT_ADMIN.push(async (req, env, path, url, ctx) => {
  const m = req.method;
  if (path === '/api/admin/rf/whoami' && m === 'GET') {
    return reply(req, { ok: true, role: ctx.role || 'owner', name: ctx.role === 'staff' ? ctx.by.slice(6) : 'admin', perms: ctx.perms || ROL_OWNER_PERMS });
  }
  if (!path.startsWith('/api/admin/rf/admin')) return null;
  if (!rolIsOwner(ctx)) return fail(req, ROL_DENY, 403);
  const t = now();

  if (path === '/api/admin/rf/admins' && m === 'GET') {
    const r = await env.DB.prepare('SELECT id, name, role, active, created_at, last_login, locked_until FROM admins ORDER BY active DESC, id DESC').all();
    return reply(req, { ok: true, admins: (r.results || []).map((x) => ({
      id: x.id, name: x.name, role: x.role, active: x.active ? 1 : 0, created_at: x.created_at, last_login: x.last_login, locked: x.locked_until > t ? 1 : 0,
    })) });
  }
  if (m !== 'POST') return null;

  if (path === '/api/admin/rf/admin/create') {
    const b = await rj(req);
    const nm = cleanText(b && typeof b.name === 'string' ? b.name : '', 40);
    if (nm.length < 2) return fail(req, 'اكتب اسم المشرف (حرفان على الأقل).');
    const all = (await env.DB.prepare('SELECT id, name FROM admins').all()).results || [];
    if (all.length >= ROL_MAX_STAFF) return fail(req, 'وصلت للحد الأقصى من المشرفين.');
    if (all.some((x) => nameKey(x.name) === nameKey(nm))) return fail(req, 'هذا الاسم مستخدم لمشرف آخر.', 409);
    const pin = tempPin();
    const h = await makePin(pin);
    let id;
    try {
      const r = await env.DB.prepare(
        "INSERT INTO admins (name, pin_hash, pin_salt, role, active, created_at, fails, locked_until) VALUES (?1,?2,?3,'staff',1,?4,0,0)"
      ).bind(nm, h.hash, h.salt, t).run();
      id = r.meta.last_row_id;
    } catch (e) { return fail(req, 'هذا الاسم مستخدم لمشرف آخر.', 409); }
    await env.DB.prepare('DELETE FROM admin_sessions WHERE admin_id = ?1').bind(id).run();
    await audit(env, 'rol_admin_create', 'admin:' + id);
    return reply(req, { ok: true, id, name: nm, pin });
  }

  if (path === '/api/admin/rf/admin/reset' || path === '/api/admin/rf/admin/toggle') {
    const b = await rj(req);
    const id = b ? toInt(b.id, 1, 2147483647) : null;
    if (!id) return fail(req, 'طلب غير صالح.');
    const a = await env.DB.prepare('SELECT id, name, active FROM admins WHERE id = ?1').bind(id).first();
    if (!a) return fail(req, 'المشرف غير موجود.', 404);
    if (path.endsWith('/reset')) {
      const pin = tempPin();
      const h = await makePin(pin);
      await env.DB.prepare('UPDATE admins SET pin_hash = ?1, pin_salt = ?2, fails = 0, locked_until = 0 WHERE id = ?3').bind(h.hash, h.salt, id).run();
      await env.DB.prepare('DELETE FROM admin_sessions WHERE admin_id = ?1').bind(id).run();
      await audit(env, 'rol_admin_reset', 'admin:' + id);
      return reply(req, { ok: true, id, name: a.name, pin });
    }
    if (b.active !== true && b.active !== false && b.active !== 0 && b.active !== 1) return fail(req, 'طلب غير صالح.');
    const on = b.active === true || b.active === 1 ? 1 : 0;
    await env.DB.prepare('UPDATE admins SET active = ?1, fails = 0, locked_until = 0 WHERE id = ?2').bind(on, id).run();
    if (!on) await env.DB.prepare('DELETE FROM admin_sessions WHERE admin_id = ?1').bind(id).run();
    await audit(env, on ? 'rol_admin_enable' : 'rol_admin_disable', 'admin:' + id);
    return reply(req, { ok: true, id, active: on });
  }
  return null;
});
