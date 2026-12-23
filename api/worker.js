
// ======== 00-core.js ========
// Anglomania Edu (Saudi) API — Cloudflare Worker + D1.
// (+ room_kv: per-teacher synced JSON, used by the Friday PWA — see 'Room KV' section.)
// Bindings: DB (D1), FILES (R2, private teacher-room files). Secret: ADMIN_PIN. Optional var: MAX_UPLOAD_MB.
const ORIGINS = [
  'https://anglomaniaedu.com',
  'https://www.anglomaniaedu.com',
  'https://ara2026fat.github.io',
  'http://localhost:8788',
  'http://localhost:8787',
];
// country -> [dial code, min national digits, max national digits]
const COUNTRIES = {
  EG: [20, 10, 10],
  SA: [966, 9, 9],
  AE: [971, 9, 9],
  KW: [965, 8, 8],
  QA: [974, 8, 8],
  BH: [973, 8, 8],
  OM: [968, 8, 8],
  JO: [962, 9, 9],
  LB: [961, 7, 8],
  SY: [963, 9, 9],
  IQ: [964, 10, 10],
  YE: [967, 9, 9],
  PS: [970, 9, 9],
  LY: [218, 9, 10],
  SD: [249, 9, 9],
  SS: [211, 9, 9],
  TN: [216, 8, 8],
  DZ: [213, 9, 9],
  MA: [212, 9, 9],
  MR: [222, 8, 8],
  SO: [252, 7, 9],
  DJ: [253, 8, 8],
  KM: [269, 7, 7],
  TR: [90, 10, 10],
  GB: [44, 10, 10],
  DE: [49, 10, 11],
  FR: [33, 9, 9],
  IT: [39, 9, 10],
  ES: [34, 9, 9],
  NL: [31, 9, 9],
  SE: [46, 7, 10],
  CH: [41, 9, 9],
  AT: [43, 10, 11],
  BE: [32, 8, 9],
  GR: [30, 10, 10],
  RU: [7, 10, 10],
  US: [1, 10, 10],
  AU: [61, 9, 9],
  NZ: [64, 8, 10],
  MY: [60, 9, 10],
  ID: [62, 9, 12],
  PK: [92, 10, 10],
  IN: [91, 10, 10],
  BD: [880, 10, 10],
  PH: [63, 10, 10],
  CN: [86, 11, 11],
  NG: [234, 10, 10],
  KE: [254, 9, 9],
  ET: [251, 9, 9],
  ZA: [27, 9, 9],
};
const ROLES = ['ولي أمر', 'طالب', 'معلم'];
const DAY = 86400;
// ---- extension points (fragments in api/src/ext-*.js push into these; see api/README-EXT.md) ----
const EXT_PRE = [];       // async (req, env, path, url) => Response|null  — runs FIRST for every request (before routing)
const EXT_ENSURE = [];    // async (env) => void  — idempotent migrations
const EXT_ADMIN = [];     // async (req, env, path, url, ctx) => Response|null  — after admin auth
const EXT_PUBLIC = [];    // async (req, env, path, url) => Response|null  — no auth
const EXT_ROOM = [];      // async (req, env, path, url, u) => Response|null  — after room auth
const EXT_SCHEDULED = []; // async (env, event) => void  — cron
let extReady = null;
function ensureExt(env) {
  if (!extReady) extReady = Promise.all(EXT_ENSURE.map((f) => f(env))).catch((e) => { extReady = null; throw e; });
  return extReady;
}
async function runExt(list, ...args) {
  for (const f of list) { const r = await f(...args); if (r) return r; }
  return null;
}

const now = () => Math.floor(Date.now() / 1000);
const enc = new TextEncoder();

async function sha256(s) {
  const b = await crypto.subtle.digest('SHA-256', enc.encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
}
function randToken() {
  const a = new Uint8Array(32);
  crypto.getRandomValues(a);
  return [...a].map((x) => x.toString(16).padStart(2, '0')).join('');
}
function safeEq(a, b) {
  const x = enc.encode(a), y = enc.encode(b);
  let d = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) d |= (x[i] || 0) ^ (y[i] || 0);
  return d === 0;
}
function cors(req) {
  const o = req.headers.get('Origin');
  const h = {
    'Vary': 'Origin',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-Filename',
    'Access-Control-Expose-Headers': 'Content-Disposition,Content-Length,Retry-After',
    'Access-Control-Max-Age': '86400',
  };
  if (o && ORIGINS.includes(o)) h['Access-Control-Allow-Origin'] = o;
  return h;
}
function reply(req, data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...cors(req) },
  });
}
const fail = (req, msg, status = 400) => reply(req, { ok: false, error: msg }, status);

async function rate(env, key, limit, windowSec) {
  const win = Math.floor(now() / windowSec);
  await env.DB.prepare(
    'INSERT INTO rate_limits (k, win, n) VALUES (?1, ?2, 1) ON CONFLICT(k, win) DO UPDATE SET n = n + 1'
  ).bind(key, win).run();
  const r = await env.DB.prepare('SELECT n FROM rate_limits WHERE k = ?1 AND win = ?2').bind(key, win).first();
  if (Math.random() < 0.02) {
    await env.DB.prepare('DELETE FROM rate_limits WHERE win < ?1').bind(win - 2).run();
  }
  return !!r && r.n <= limit;
}
async function readJson(req) {
  try {
    const t = await req.text();
    if (t.length > 8000) return null;
    return JSON.parse(t);
  } catch { return null; }
}

// ---- validation ----
const NAME_PART = /^[\p{L}\p{M}'’\-]{2,20}$/u;
function cleanName(raw) {
  const s = String(raw || '').replace(/\s+/g, ' ').trim();
  const parts = s.split(' ');
  if (parts.length < 2 || parts.length > 3) return null;
  if (!parts.every((p) => NAME_PART.test(p))) return null;
  return parts.join(' ');
}
const nameKey = (n) =>
  n.normalize('NFKD').replace(/[ً-ٰٟـ]/g, '').replace(/[أإآ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه').toLowerCase();

function cleanPhone(raw) {
  let s = String(raw || '').trim();
  const hadPlus = s.startsWith('+') || /^[\s\u200e\u200f]*(\+|00)/.test(s);
  let digits = s.replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/\D/g, '');
  if (!hadPlus) return { err: 'اكتب الرقم بمفتاح الدولة، مثال: ‎+966 5x xxx xxxx' };
  digits = digits.replace(/^00/, '');
  let best = null;
  for (const [code, [dial, mn, mx]] of Object.entries(COUNTRIES)) {
    const ds = String(dial);
    if (digits.startsWith(ds) && (!best || ds.length > String(best.dial).length)) {
      const nat = digits.slice(ds.length).replace(/^0+(?=\d{7})/, '');
      best = { code, dial, nat, mn, mx };
    }
  }
  if (!best) return { err: 'مفتاح الدولة غير معروف عندنا، تواصل معنا على واتساب.' };
  if (best.nat.length < best.mn || best.nat.length > best.mx) return { err: 'رقم الهاتف غير صحيح، تأكد منه.' };
  return { phone: best.dial + best.nat, country: best.code };
}

// ---- auth ----
async function userFrom(req, env) {
  const m = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.get('Authorization') || '');
  if (!m) return null;
  const u = await env.DB.prepare(
    'SELECT u.id, u.name, u.phone, u.country, u.role FROM user_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = ?1'
  ).bind(await sha256(m[1])).first();
  if (u) await env.DB.prepare('UPDATE users SET last_seen = ?1 WHERE id = ?2').bind(now(), u.id).run();
  return u || null;
}
async function adminFrom(req, env) {
  const m = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.get('Authorization') || '');
  if (!m) return false;
  const r = await env.DB.prepare('SELECT 1 AS ok FROM admin_sessions WHERE token_hash = ?1 AND expires_at > ?2')
    .bind(await sha256(m[1]), now()).first();
  return !!r;
}
const ip = (req) => req.headers.get('CF-Connecting-IP') || 'x';
const audit = (env, action, ref) =>
  env.DB.prepare('INSERT INTO audit_log (ts, action, ref) VALUES (?1, ?2, ?3)').bind(now(), action, ref || null).run();

// ---- handlers ----
async function addToken(env, userId, th) {
  await env.DB.prepare('INSERT INTO user_tokens (token_hash, user_id, created_at) VALUES (?1, ?2, ?3)').bind(th, userId, now()).run();
  // keep the 5 newest devices per user
  await env.DB.prepare(
    'DELETE FROM user_tokens WHERE user_id = ?1 AND token_hash NOT IN (SELECT token_hash FROM user_tokens WHERE user_id = ?1 ORDER BY created_at DESC LIMIT 5)'
  ).bind(userId).run();
}

async function register(req, env) {
  if (!(await rate(env, 'reg:' + ip(req), 10, 3600))) return fail(req, 'محاولات كثيرة، جرّب بعد قليل.', 429);
  const b = await readJson(req);
  if (!b) return fail(req, 'طلب غير صالح.');
  const name = cleanName(b.name);
  if (!name) return fail(req, 'اكتب اسمك ثنائياً أو ثلاثياً (مثال: أحمد محمد علي).');
  const cp = cleanPhone(b.phone);
  if (cp.err) return fail(req, cp.err);
  const { phone, country } = cp;
  const role = ROLES.includes(b.role) ? b.role : null;
  if (b.consent !== true) return fail(req, 'وافق على استخدام الاسم والرقم للتواصل.');

  const token = randToken();
  const th = await sha256(token);
  const ex = await env.DB.prepare('SELECT id, name FROM users WHERE phone = ?1').bind(phone).first();
  if (ex) {
    if (nameKey(ex.name) !== nameKey(name)) {
      return fail(req, 'هذا الرقم مسجّل باسم مختلف. اكتب نفس الاسم الذي سجّلت به، أو تواصل مع الإدارة.', 409);
    }
    await addToken(env, ex.id, th);
    await env.DB.prepare('UPDATE users SET last_seen = ?1 WHERE id = ?2').bind(now(), ex.id).run();
    return reply(req, { ok: true, token, user: { name: ex.name, country, role }, returning: true });
  }
  const ins = await env.DB.prepare(
    'INSERT INTO users (name, phone, country, role, created_at, last_seen) VALUES (?1,?2,?3,?4,?5,?5)'
  ).bind(name, phone, country, role, now()).run();
  await addToken(env, ins.meta.last_row_id, th);
  return reply(req, { ok: true, token, user: { name, country, role }, returning: false });
}

async function ask(req, env, u) {
  const b = await readJson(req);
  const body = String((b && b.body) || '').trim();
  if (body.length < 3) return fail(req, 'اكتب سؤالك (٣ أحرف على الأقل).');
  if (body.length > 1000) return fail(req, 'السؤال طويل، اختصره (١٠٠٠ حرف كحد أقصى).');
  if (!(await rate(env, 'ask:' + u.id, 6, DAY))) return fail(req, 'وصلت للحد اليومي للأسئلة (٦). جرّب غداً.', 429);
  const r = await env.DB.prepare('INSERT INTO asks (user_id, body, created_at) VALUES (?1,?2,?3)').bind(u.id, body, now()).run();
  return reply(req, { ok: true, id: r.meta.last_row_id });
}
async function myAsks(req, env, u, url) {
  const rows = await env.DB.prepare(
    'SELECT id, body, answer, answered_at, seen, created_at FROM asks WHERE user_id = ?1 AND hidden = 0 ORDER BY created_at DESC LIMIT 50'
  ).bind(u.id).all();
  const list = rows.results || [];
  const unseen = list.filter((a) => a.answer && !a.seen).length;
  if (url.searchParams.get('seen') === '1' && unseen) {
    await env.DB.prepare('UPDATE asks SET seen = 1 WHERE user_id = ?1 AND answer IS NOT NULL').bind(u.id).run();
  }
  return reply(req, { ok: true, asks: list, unseen });
}

// ---- TOTP (RFC 6238): SHA-1, 6 digits, 30 s step, +-1 step tolerance ----
function b32dec(str) {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = str.toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = '', out = [];
  for (const ch of clean) bits += A.indexOf(ch).toString(2).padStart(5, '0');
  for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2));
  return new Uint8Array(out);
}
async function totpAt(secret, step) {
  const key = await crypto.subtle.importKey('raw', b32dec(secret), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const msg = new Uint8Array(8);
  let v = step;
  for (let i = 7; i >= 0; i--) { msg[i] = v & 255; v = Math.floor(v / 256); }
  const h = new Uint8Array(await crypto.subtle.sign('HMAC', key, msg));
  const o = h[19] & 15;
  const n = ((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 1000000).padStart(6, '0');
}
async function totpOk(secret, code) {
  const step = Math.floor(Date.now() / 30000);
  let ok = false;
  for (const d of [-1, 0, 1]) { if (safeEq(await totpAt(secret, step + d), code)) ok = true; }
  return ok;
}

async function adminLogin(req, env) {
  if (!(await rate(env, 'adm:' + ip(req), 10, 900))) return fail(req, 'محاولات كثيرة، انتظر ١٥ دقيقة.', 429);
  const b = await readJson(req);
  const pin = String((b && b.pin) || '');
  if (!env.ADMIN_PIN || !safeEq(pin, String(env.ADMIN_PIN))) return fail(req, 'كلمة المرور غير صحيحة.', 401);
  // Optional 2-step verification: active only when the secret ADMIN_TOTP (base32) is set.
  if (env.ADMIN_TOTP) {
    const raw = String((b && b.code) || '').trim();
    if (!raw) return reply(req, { ok: false, need_code: true, error: 'أدخل رمز التحقق من تطبيق المصادقة.' }, 401);
    // Optional second password (secret ADMIN_WORK_PIN, >= 12 chars) accepted instead of the app code, e.g. when the phone is unavailable.
    // Not a 6-8 digit code; has its own stricter attempt limit (5 per 15 min per IP); every use is written to the audit log.
    const wp = env.ADMIN_WORK_PIN ? String(env.ADMIN_WORK_PIN) : '';
    let okSecond = false;
    if (wp.length >= 12 && !/^\d{6,8}$/.test(raw)) {
      if (!(await rate(env, 'admw:' + ip(req), 5, 900))) return fail(req, 'محاولات كثيرة، انتظر ١٥ دقيقة.', 429);
      okSecond = safeEq(raw, wp);
      if (okSecond) await audit(env, 'login-second-password', null);
    }
    if (!okSecond) {
      const code = raw.replace(/\D/g, '');
      if (!code || !(await totpOk(String(env.ADMIN_TOTP), code))) return reply(req, { ok: false, need_code: true, error: 'رمز التحقق غير صحيح أو منتهي.' }, 401);
    }
  }
  const token = randToken();
  await env.DB.prepare('DELETE FROM admin_sessions WHERE expires_at < ?1').bind(now()).run();
  await env.DB.prepare('INSERT INTO admin_sessions (token_hash, expires_at) VALUES (?1, ?2)')
    .bind(await sha256(token), now() + 12 * 3600).run();
  await audit(env, 'login', null);
  return reply(req, { ok: true, token });
}

async function adminRoutes(req, env, path, url) {
  if (!(await adminFrom(req, env))) return fail(req, 'انتهت الجلسة، سجّل الدخول من جديد.', 401);
  await ensureRoom(env); await ensureExt(env);
  const ctx = { by: 'admin', t: now() };
  { const x = await runExt(EXT_ADMIN, req, env, path, url, ctx); if (x) return x; }
  if (path.startsWith('/api/admin/rf/')) return await adminRoom(req, env, path, url, ctx);
  if (path === '/api/admin/summary' && req.method === 'GET') {
    const t = now() - DAY;
    const [u, u24, open, all] = await Promise.all([
      env.DB.prepare('SELECT COUNT(*) AS n FROM users').first(),
      env.DB.prepare('SELECT COUNT(*) AS n FROM users WHERE created_at > ?1').bind(t).first(),
      env.DB.prepare('SELECT COUNT(*) AS n FROM asks WHERE answer IS NULL AND hidden = 0').first(),
      env.DB.prepare('SELECT COUNT(*) AS n FROM asks').first(),
    ]);
    const [byC, byR, perDay] = await Promise.all([
      env.DB.prepare('SELECT country, COUNT(*) AS n FROM users GROUP BY country ORDER BY n DESC').all(),
      env.DB.prepare("SELECT COALESCE(role, 'غير محدد') AS role, COUNT(*) AS n FROM users GROUP BY role ORDER BY n DESC").all(),
      env.DB.prepare('SELECT CAST(created_at / 86400 AS INTEGER) AS d, COUNT(*) AS n FROM asks WHERE created_at > ?1 GROUP BY d ORDER BY d').bind(now() - 7 * DAY).all(),
    ]);
    return reply(req, {
      ok: true, users: u.n, users24: u24.n, openAsks: open.n, asks: all.n,
      byCountry: byC.results || [], byRole: byR.results || [], asksPerDay: perDay.results || [],
    });
  }
  if (path === '/api/admin/users' && req.method === 'GET') {
    const r = await env.DB.prepare(
      'SELECT id, name, phone, country, role, created_at, last_seen FROM users ORDER BY created_at DESC LIMIT 500'
    ).all();
    return reply(req, { ok: true, users: r.results || [] });
  }
  if (path === '/api/admin/asks' && req.method === 'GET') {
    const open = url.searchParams.get('status') !== 'all';
    const r = await env.DB.prepare(
      `SELECT a.id, a.body, a.answer, a.answered_at, a.created_at, a.hidden, u.name, u.phone, u.country, u.role
       FROM asks a JOIN users u ON u.id = a.user_id
       ${open ? 'WHERE a.answer IS NULL AND a.hidden = 0' : ''}
       ORDER BY a.created_at DESC LIMIT 200`
    ).all();
    return reply(req, { ok: true, asks: r.results || [] });
  }
  if (path === '/api/admin/answer' && req.method === 'POST') {
    const b = await readJson(req);
    const id = Number(b && b.id), answer = String((b && b.answer) || '').trim();
    if (!id || answer.length < 1) return fail(req, 'اكتب الإجابة.');
    if (answer.length > 3000) return fail(req, 'الإجابة طويلة جداً.');
    await env.DB.prepare('UPDATE asks SET answer = ?1, answered_at = ?2, seen = 0 WHERE id = ?3').bind(answer, now(), id).run();
    await audit(env, 'answer', String(id));
    return reply(req, { ok: true });
  }
  if (path === '/api/admin/hide' && req.method === 'POST') {
    const b = await readJson(req);
    const id = Number(b && b.id);
    if (!id) return fail(req, 'طلب غير صالح.');
    await env.DB.prepare('UPDATE asks SET hidden = ?1 WHERE id = ?2').bind(b.hidden ? 1 : 0, id).run();
    await audit(env, b.hidden ? 'hide' : 'unhide', String(id));
    return reply(req, { ok: true });
  }
  if (path === '/api/admin/deluser' && req.method === 'POST') {
    const b = await readJson(req);
    const id = Number(b && b.id);
    if (!id) return fail(req, 'طلب غير صالح.');
    await env.DB.prepare('DELETE FROM asks WHERE user_id = ?1').bind(id).run();
    await env.DB.prepare('DELETE FROM user_tokens WHERE user_id = ?1').bind(id).run();
    await purgeRoomUser(env, id);
    await env.DB.prepare('DELETE FROM users WHERE id = ?1').bind(id).run();
    await audit(env, 'deluser', String(id));
    return reply(req, { ok: true });
  }
  if (path === '/api/admin/sessions' && req.method === 'GET') {
    const r = await env.DB.prepare('SELECT id, title, starts_at, link, note FROM sessions ORDER BY starts_at DESC LIMIT 100').all();
    return reply(req, { ok: true, sessions: r.results || [] });
  }
  if (path === '/api/admin/session' && req.method === 'POST') {
    const b = await readJson(req);
    const title = String((b && b.title) || '').trim().slice(0, 120);
    const note = String((b && b.note) || '').trim().slice(0, 300);
    const link = String((b && b.link) || '').trim().slice(0, 500);
    const at = Number(b && b.starts_at);
    if (title.length < 3) return fail(req, 'اكتب عنوان الحصة.');
    if (!at || at < 1e9) return fail(req, 'حدد موعد الحصة.');
    if (link && !/^https:\/\/[^\s]+$/i.test(link)) return fail(req, 'الرابط يجب أن يبدأ بـ https://');
    await env.DB.prepare('INSERT INTO sessions (title, starts_at, link, note, created_at) VALUES (?1,?2,?3,?4,?5)')
      .bind(title, Math.floor(at), link || null, note || null, now()).run();
    await audit(env, 'session_add', title);
    return reply(req, { ok: true });
  }
  if (path === '/api/admin/session/delete' && req.method === 'POST') {
    const b = await readJson(req);
    const id = Number(b && b.id);
    if (!id) return fail(req, 'طلب غير صالح.');
    await env.DB.prepare('DELETE FROM sessions WHERE id = ?1').bind(id).run();
    await audit(env, 'session_del', String(id));
    return reply(req, { ok: true });
  }
  return fail(req, 'غير موجود.', 404);
}

// =====================================================================
// Teacher Room ("غرفتي") — private file vault. Additive: touches only the
// room_* / files / entitlements / downloads tables and the optional users
// columns below.
// =====================================================================
const PBKDF2_ITERS = 100000; // Workers WebCrypto cap
const SESSION_TTL = 30 * DAY;
const MAX_DEVICES = 3;
const MAX_FAILS = 5;
const LOCK_SEC = 900;
const SOON = 7 * DAY;
const MAX_JSON = 8192;
const MAX_UPLOAD_MB_DEFAULT = 95;
const GENERIC_LOGIN = 'الرقم أو الرمز السري غير صحيح.';
const LOCKED_MSG = 'محاولات كثيرة. انتظر ١٥ دقيقة ثم حاول من جديد.';
// 429 for lockouts: JSON body carries retry_after (seconds) and the standard Retry-After header is set too.
function locked(req, secs) {
  const s = Math.max(1, Math.min(LOCK_SEC, Math.ceil(secs || LOCK_SEC)));
  const r = reply(req, { ok: false, error: LOCKED_MSG, retry_after: s }, 429);
  r.headers.set('Retry-After', String(s));
  return r;
}
const winLeft = (sec) => sec - (now() % sec);
const ROOM_COLS = [
  ['pin_hash', 'TEXT'],
  ['pin_salt', 'TEXT'],
  ['pin_fails', 'INTEGER DEFAULT 0'],
  ['pin_locked_until', 'INTEGER DEFAULT 0'],
  ['must_change', 'INTEGER DEFAULT 0'],
  ['room_enabled', 'INTEGER DEFAULT 0'],
  ['room_last_login', 'INTEGER'],
  ['is_partner', 'INTEGER DEFAULT 0'],
];
// Extension allow-list -> MIME. Anything else (html, svg, js ...) is refused.
const MIME_BY_EXT = {
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  txt: 'text/plain; charset=utf-8',
  zip: 'application/zip',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  wav: 'audio/wav',
  mp4: 'video/mp4',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  epub: 'application/epub+zip',
};

const hex = (u8) => [...u8].map((x) => x.toString(16).padStart(2, '0')).join('');
const unhex = (h) => Uint8Array.from(h.match(/../g) || [], (x) => parseInt(x, 16));
const randHex = (n) => { const a = new Uint8Array(n); crypto.getRandomValues(a); return hex(a); };
function toInt(v, min, max) {
  if (typeof v === 'string' && /^\d{1,10}$/.test(v)) v = Number(v);
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) return null;
  return v;
}
async function rj(req) {
  const cl = req.headers.get('Content-Length');
  if (cl && Number(cl) > MAX_JSON) return null;
  const b = await readJson(req);
  return b && typeof b === 'object' && !Array.isArray(b) ? b : null;
}
const cleanText = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

// ---- one-time, tolerant migration of users columns (the ALTER file is optional) ----
let roomReady = null;
function ensureRoom(env) {
  if (!roomReady) {
    roomReady = (async () => {
      const r = await env.DB.prepare('PRAGMA table_info(users)').all();
      const have = new Set((r.results || []).map((c) => c.name));
      for (const [c, def] of ROOM_COLS) {
        if (!have.has(c)) {
          try { await env.DB.prepare(`ALTER TABLE users ADD COLUMN ${c} ${def}`).run(); } catch (e) { /* already added by a parallel request */ }
        }
      }
    })().catch(() => { roomReady = null; });
  }
  return roomReady;
}

// ---- PIN handling ----
async function pbkdf2(pin, saltHex, iters) {
  const key = await crypto.subtle.importKey('raw', enc.encode(pin), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: unhex(saltHex), iterations: iters }, key, 256);
  return hex(new Uint8Array(bits));
}
async function makePin(pin) {
  const salt = randHex(16);
  return { salt, hash: `pbkdf2-sha256$${PBKDF2_ITERS}$${await pbkdf2(pin, salt, PBKDF2_ITERS)}` };
}
async function checkPin(pin, stored, saltHex) {
  const m = /^pbkdf2-sha256\$(\d{4,7})\$([a-f0-9]{64})$/.exec(stored || '');
  const iters = m ? Math.min(Number(m[1]), PBKDF2_ITERS) : PBKDF2_ITERS;
  const got = await pbkdf2(pin, /^[a-f0-9]{32}$/.test(saltHex || '') ? saltHex : '00'.repeat(16), iters);
  return safeEq(got, m ? m[2] : '0'.repeat(64)) && !!m;
}
const DUMMY_SALT = '5a'.repeat(16);
async function dummyHash() { await pbkdf2('000000', DUMMY_SALT, PBKDF2_ITERS); }
const COMMON_PINS = new Set([
  '123123', '112233', '121212', '159753', '147258', '258369', '789456', '456789', '123321', '654321', '123654',
  '520520', '521521', '131313', '696969', '100000', '200000', '000001', '102030', '010203', '246810', '135790',
  '147852', '741852', '963852', '852456', '123789', '321321', '998877', '778899', '202020', '101010',
]);
function isWeakPin(p) {
  if (!/^\d{6}$/.test(p)) return true;
  const d = [...p].map(Number);
  if (new Set(d).size <= 2) return true; // 111111, 121212, 100000 ...
  let up = true, down = true;
  for (let i = 1; i < 6; i++) {
    if ((d[i] - d[i - 1] + 10) % 10 !== 1) up = false;
    if ((d[i - 1] - d[i] + 10) % 10 !== 1) down = false;
  }
  if (up || down) return true; // 123456, 654321, 345678, 901234
  if (p.slice(0, 3) === p.slice(3)) return true; // 123123, 482482
  if (p[0] === p[1] && p[2] === p[3] && p[4] === p[5]) return true; // 112233, 884455
  return COMMON_PINS.has(p);
}
function tempPin() {
  for (;;) {
    const a = new Uint32Array(1);
    let n;
    do { crypto.getRandomValues(a); n = a[0]; } while (n >= 4294000000); // avoid modulo bias
    const p = String(n % 1000000).padStart(6, '0');
    if (!isWeakPin(p)) return p;
  }
}

// ---- sessions ----
async function roomFrom(req, env) {
  const m = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.get('Authorization') || '');
  if (!m) return null;
  const th = await sha256(m[1]);
  const u = await env.DB.prepare(
    `SELECT u.id, u.name, u.phone, u.must_change, COALESCE(u.is_partner,0) AS is_partner FROM room_sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ?1 AND s.expires_at > ?2 AND u.room_enabled = 1 AND u.pin_hash IS NOT NULL`
  ).bind(th, now()).first();
  return u ? { ...u, th } : null;
}
async function revokeSessions(env, userId, exceptHash) {
  if (exceptHash) await env.DB.prepare('DELETE FROM room_sessions WHERE user_id = ?1 AND token_hash != ?2').bind(userId, exceptHash).run();
  else await env.DB.prepare('DELETE FROM room_sessions WHERE user_id = ?1').bind(userId).run();
}
async function openSession(env, userId) {
  const token = randToken();
  const t = now();
  await env.DB.prepare('DELETE FROM room_sessions WHERE expires_at < ?1').bind(t).run();
  await env.DB.prepare('INSERT INTO room_sessions (token_hash, user_id, created_at, expires_at) VALUES (?1,?2,?3,?4)')
    .bind(await sha256(token), userId, t, t + SESSION_TTL).run();
  await env.DB.prepare(
    'DELETE FROM room_sessions WHERE user_id = ?1 AND token_hash NOT IN (SELECT token_hash FROM room_sessions WHERE user_id = ?1 ORDER BY created_at DESC, rowid DESC LIMIT ?2)'
  ).bind(userId, MAX_DEVICES).run();
  return token;
}
async function purgeRoomUser(env, userId) {
  try {
    await env.DB.prepare('DELETE FROM room_sessions WHERE user_id = ?1').bind(userId).run();
    await env.DB.prepare('DELETE FROM downloads WHERE entitlement_id IN (SELECT id FROM entitlements WHERE user_id = ?1)').bind(userId).run();
    await env.DB.prepare('DELETE FROM entitlements WHERE user_id = ?1').bind(userId).run();
  } catch (e) { /* room tables not installed yet */ }
  try { await env.DB.prepare('DELETE FROM room_kv WHERE user_id = ?1').bind(userId).run(); } catch (e) { /* kv table not installed yet */ }
}

// ---- failure counters (same behaviour for existing and unknown phones) ----
// 5 wrong PINs inside a 15-minute window -> a REAL 15-minute lock (row 'lock:<phone>' whose `win` column holds the unlock time),
// after which the counter starts from zero again. Identical for known and unknown phones (no existence oracle).
const lockKey = (phone) => 'lock:' + phone;
async function failCount(env, phone) {
  const win = Math.floor(now() / LOCK_SEC);
  const r = await env.DB.prepare('SELECT n FROM rate_limits WHERE k = ?1 AND win = ?2').bind('lf:' + phone, win).first();
  return r ? r.n : 0;
}
async function lockLeft(env, phone) {
  const r = await env.DB.prepare('SELECT MAX(win) AS w FROM rate_limits WHERE k = ?1').bind(lockKey(phone)).first();
  const left = r && r.w ? r.w - now() : 0;
  return left > 0 ? left : 0;
}
const bumpFail = (env, phone) => rate(env, 'lf:' + phone, 1e9, LOCK_SEC);
const clearFails = (env, phone) =>
  env.DB.prepare('DELETE FROM rate_limits WHERE k = ?1 OR k = ?2').bind('lf:' + phone, lockKey(phone)).run();
// counts one failure; returns true when this failure triggered the lock
async function noteFailure(env, phone) {
  await bumpFail(env, phone);
  const n = await failCount(env, phone);
  if (n < MAX_FAILS) return n;
  await env.DB.prepare('DELETE FROM rate_limits WHERE k = ?1 OR k = ?2').bind('lf:' + phone, lockKey(phone)).run();
  await env.DB.prepare('INSERT INTO rate_limits (k, win, n) VALUES (?1, ?2, 1)').bind(lockKey(phone), now() + LOCK_SEC).run();
  return true;
}
async function recordUserFailure(env, u, key) {
  const r = await noteFailure(env, key);
  if (r === true) {
    await env.DB.prepare('UPDATE users SET pin_fails = 0, pin_locked_until = ?1 WHERE id = ?2').bind(now() + LOCK_SEC, u.id).run();
    await audit(env, 'room_lock', String(u.id));
    return true;
  }
  await env.DB.prepare('UPDATE users SET pin_fails = ?1 WHERE id = ?2').bind(r, u.id).run();
  return false;
}

// ---- teacher routes ----
async function roomLogin(req, env) {
  if (!(await rate(env, 'rl:' + ip(req), 30, LOCK_SEC))) return locked(req, winLeft(LOCK_SEC));
  const b = await rj(req);
  if (!b) return fail(req, 'طلب غير صالح.');
  const cp = cleanPhone(b.phone);
  if (cp.err) return fail(req, cp.err);
  const phone = cp.phone;
  const pin = typeof b.pin === 'string' ? b.pin : String(b.pin == null ? '' : b.pin);
  if (!/^\d{6}$/.test(pin)) { await dummyHash(); return fail(req, GENERIC_LOGIN, 401); }
  { const left = await lockLeft(env, phone); if (left) { await dummyHash(); return locked(req, left); } }
  const u = await env.DB.prepare(
    'SELECT id, name, pin_hash, pin_salt, pin_fails, pin_locked_until, must_change, room_enabled FROM users WHERE phone = ?1'
  ).bind(phone).first();
  if (!u || !u.room_enabled || !u.pin_hash) {
    await dummyHash();
    if ((await noteFailure(env, phone)) === true) return locked(req, LOCK_SEC);
    return fail(req, GENERIC_LOGIN, 401);
  }
  if ((u.pin_locked_until || 0) > now()) { await dummyHash(); return locked(req, u.pin_locked_until - now()); }
  const ok = await checkPin(pin, u.pin_hash, u.pin_salt);
  if (!ok) {
    if ((await recordUserFailure(env, u, phone)) === true) return locked(req, LOCK_SEC);
    return fail(req, GENERIC_LOGIN, 401);
  }
  await clearFails(env, phone);
  await env.DB.prepare('UPDATE users SET pin_fails = 0, pin_locked_until = 0, room_last_login = ?1 WHERE id = ?2').bind(now(), u.id).run();
  const token = await openSession(env, u.id);
  return reply(req, { ok: true, token, must_change: !!u.must_change, user: { name: u.name } });
}

async function roomChangePin(req, env, u) {
  const b = await rj(req);
  if (!b) return fail(req, 'طلب غير صالح.');
  const oldPin = String(b.old == null ? '' : b.old), newPin = String(b.new == null ? '' : b.new);
  if (!/^\d{6}$/.test(newPin)) return fail(req, 'الرمز الجديد يجب أن يكون ٦ أرقام.');
  if (isWeakPin(newPin)) return fail(req, 'الرمز الجديد سهل التخمين (أرقام متكررة أو متسلسلة). اختر رمزاً آخر.');
  if (!(await rate(env, 'rpc:' + u.id, 20, 3600))) return fail(req, 'محاولات كثيرة، جرّب بعد قليل.', 429);
  const row = await env.DB.prepare('SELECT id, pin_hash, pin_salt, pin_fails, pin_locked_until FROM users WHERE id = ?1').bind(u.id).first();
  if (!row) return fail(req, 'غير مسجّل.', 401);
  if ((row.pin_locked_until || 0) > now()) return locked(req, row.pin_locked_until - now());
  if (!/^\d{6}$/.test(oldPin) || !(await checkPin(oldPin, row.pin_hash, row.pin_salt))) {
    await recordUserFailure(env, row, 'u' + u.id);
    return fail(req, 'الرمز الحالي غير صحيح.', 403);
  }
  if (oldPin === newPin) return fail(req, 'اختر رمزاً مختلفاً عن الحالي.');
  const h = await makePin(newPin);
  await env.DB.prepare('UPDATE users SET pin_hash = ?1, pin_salt = ?2, must_change = 0, pin_fails = 0, pin_locked_until = 0 WHERE id = ?3')
    .bind(h.hash, h.salt, u.id).run();
  await revokeSessions(env, u.id, u.th);
  return reply(req, { ok: true });
}

const VALID_ENT = '(e.revoked_at IS NULL AND (e.expires_at IS NULL OR e.expires_at > ?2))';
function maskPhone(p) {
  const s = String(p);
  return s.length <= 6 ? '***' : '+' + s.slice(0, 2) + '*'.repeat(Math.max(3, s.length - 6)) + s.slice(-4);
}
function fileView(r, t) {
  return {
    ent_id: r.ent_id, title: r.title, description: r.description, category: r.category, mime: r.mime, size: r.size,
    expires_at: r.expires_at == null ? null : r.expires_at,
    days_left: r.expires_at == null ? null : Math.max(1, Math.ceil((r.expires_at - t) / DAY)),
    expiring_soon: r.expires_at != null && r.expires_at - t <= SOON,
    granted_at: r.granted_at, source: r.source,
  };
}
async function myFiles(env, userId) {
  const t = now();
  const r = await env.DB.prepare(
    `SELECT e.id AS ent_id, e.expires_at, e.granted_at, e.source, f.title, f.description, f.category, f.mime, f.size
     FROM entitlements e JOIN files f ON f.id = e.file_id
     WHERE e.user_id = ?1 AND f.active = 1 AND ${VALID_ENT} LIMIT 500`
  ).bind(userId, t).all();
  const list = (r.results || []).map((x) => fileView(x, t));
  list.sort((a, b) => {
    if (a.expiring_soon !== b.expiring_soon) return a.expiring_soon ? -1 : 1;
    if (a.expiring_soon) return a.expires_at - b.expires_at;
    return b.granted_at - a.granted_at;
  });
  return list;
}

function dispositionName(title, key) {
  const ext = (/\.([a-z0-9]{1,5})$/i.exec(key) || [, 'bin'])[1].toLowerCase();
  const base = String(title).replace(/[^\p{L}\p{N} _\-]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'file';
  const star = encodeURIComponent(base + '.' + ext).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  const ascii = (base.replace(/[^A-Za-z0-9 _\-]+/g, '').replace(/\s+/g, '_').replace(/^_+|_+$/g, '') || 'file') + '.' + ext;
  return `attachment; filename="${ascii}"; filename*=UTF-8''${star}`;
}

async function roomDownload(req, env, u, entId) {
  if (!/^[a-f0-9]{24}$/.test(entId)) return fail(req, 'غير موجود.', 404);
  if (!(await rate(env, 'dl:' + u.id, 60, 3600))) return fail(req, 'تحميلات كثيرة، جرّب بعد قليل.', 429);
  const e = await env.DB.prepare(
    `SELECT e.id, e.order_ref, e.revoked_at, e.expires_at, f.active, f.r2_key, f.title, f.mime
     FROM entitlements e JOIN files f ON f.id = e.file_id WHERE e.id = ?1 AND e.user_id = ?2`
  ).bind(entId, u.id).first();
  if (!e) return fail(req, 'غير موجود.', 404); // also the answer for another teacher's id (no IDOR hint)
  if (e.revoked_at) return fail(req, 'تم إيقاف هذا الملف من الإدارة.', 403);
  if (e.expires_at != null && e.expires_at <= now()) return fail(req, 'انتهت صلاحية هذا الملف.', 410);
  if (!e.active) return fail(req, 'هذا الملف لم يعد متاحاً.', 410);
  const obj = await env.FILES.get(e.r2_key);
  if (!obj) return fail(req, 'الملف غير متوفر حالياً، تواصل مع الإدارة.', 404);
  await env.DB.prepare('INSERT INTO downloads (entitlement_id, ts) VALUES (?1, ?2)').bind(e.id, now()).run();
  let outBody = obj.body, outLen = obj.size;
  if (typeof stStampHook === 'function' && /pdf/i.test(e.mime || '')) { // optional per-buyer stamp (ext-stamp.js); any failure serves the original
    try {
      const sp = await stStampHook(env, obj, { phone: u.phone, order: e.order_ref, ent: e.id });
      if (sp) { outBody = sp; outLen = sp.byteLength; }
    } catch (err) {
      const again = await env.FILES.get(e.r2_key);
      if (!again) return fail(req, 'الملف غير متوفر حالياً، تواصل مع الإدارة.', 404);
      outBody = again.body; outLen = again.size;
    }
  }
  return new Response(outBody, {
    status: 200,
    headers: {
      'Content-Type': e.mime || 'application/octet-stream',
      'Content-Length': String(outLen),
      'Content-Disposition': dispositionName(e.title, e.r2_key),
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      ...cors(req),
    },
  });
}

async function grantEnt(env, userId, fileId, expiresAt, source, note, orderRef, by) {
  const t = now();
  const upd = async () => {
    const ex = await env.DB.prepare('SELECT id FROM entitlements WHERE user_id = ?1 AND file_id = ?2 AND revoked_at IS NULL').bind(userId, fileId).first();
    if (!ex) return null;
    await env.DB.prepare(
      'UPDATE entitlements SET expires_at = ?1, granted_at = ?2, source = ?3, note = COALESCE(?4, note), order_ref = COALESCE(?5, order_ref), granted_by = ?6 WHERE id = ?7'
    ).bind(expiresAt, t, source, note, orderRef, by, ex.id).run();
    return ex.id;
  };
  const prev = await upd();
  if (prev) return { id: prev, renewed: true };
  const id = randHex(12);
  try {
    await env.DB.prepare(
      'INSERT INTO entitlements (id, user_id, file_id, source, order_ref, note, granted_at, expires_at, revoked_at, granted_by) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,NULL,?9)'
    ).bind(id, userId, fileId, source, orderRef, note, t, expiresAt, by).run();
    return { id, renewed: false };
  } catch (e) {
    const again = await upd(); // lost a race against the unique index
    if (again) return { id: again, renewed: true };
    throw e;
  }
}

// =====================================================================
// Room KV — per-teacher synced JSON documents (Friday PWA). Additive.
//   GET /api/room/kv/<key>  -> { ok, key, v: <doc|null>, updated_at, now }
//   PUT /api/room/kv/<key>  body { v: <doc>, base?: <updated_at> }  -> merged doc
// Security: the owner is ALWAYS the session user (never taken from the URL/body), so one
// teacher can never read or write another's rows. Keys are allow-listed. Values are validated
// field by field (no arbitrary JSON stored) and capped at KV_MAX_BYTES.
// Conflict handling: the stored doc and the incoming doc are MERGED per entry (newest `t` wins;
// deletions are tombstones {d:1,t}); the write is a compare-and-swap on updated_at (retry on race).
// =====================================================================
const KV_KEYS = new Set(['friday-v1']);
const KV_MAX_BYTES = 200 * 1024;
const KV_TOMB_TTL_MS = 180 * DAY * 1000;
const KV_FUTURE_SKEW_MS = 10 * 60 * 1000;
const KV_MAX_ENTRIES = 3000;
const KV_SECTIONS = ['st', 'tr', 'check', 'min', 'notes', 'custom', 'q'];
const KV_TEXT_MAX = 20000;
const KV_RATE = { get: 240, put: 200, win: 600 }; // a debounced editor sends ~1 PUT per 2.5 s at most
let kvReady = null;
function ensureKv(env) {
  if (!kvReady) {
    kvReady = env.DB.prepare(
      'CREATE TABLE IF NOT EXISTS room_kv (user_id INTEGER NOT NULL, k TEXT NOT NULL, v TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (user_id, k))'
    ).run().catch(() => { kvReady = null; });
  }
  return kvReady;
}
const isInt = (n, a, b) => typeof n === 'number' && Number.isInteger(n) && n >= a && n <= b;
const isStr = (s, max) => typeof s === 'string' && s.length <= max;
const hasCtl = (s) => /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(s);
// per-section validators -> (key, value) => boolean
const KV_RULES = {
  st: (k, v) => /^([1-9]|1[0-2])$/.test(k) && isInt(v, 1, 3),
  tr: (k, v) => /^([1-9]|1[0-2])$/.test(k) && (v === 'en' || v === 'mo'),
  check: (k, v) => /^\d{1,3}$/.test(k) && v === 1,
  min: (k, v) => /^([1-9]|1[0-2])$/.test(k) && typeof v === 'number' && isFinite(v) && v >= 0 && v <= 86400,
  notes: (k, v) => /^w([1-9]|1[0-2])(:(en|mo):[0-9])?$/.test(k) && isStr(v, KV_TEXT_MAX) && !hasCtl(v),
  // audience questions inbox: { text, who, src: fb|wa|live|other, st: 1 new|2 postponed|3 answered, w: postponed-to week (0 = none), ep: episode it came up in (0 = none), ans: answer notes, ts: created ms }
  q: (k, v) => /^[A-Za-z0-9_-]{1,40}$/.test(k) && v && typeof v === 'object' && !Array.isArray(v)
    && isStr(v.text, 2000) && isStr(v.who, 60) && ['fb', 'wa', 'live', 'other'].includes(v.src) && isInt(v.st, 1, 3)
    && isInt(v.w, 0, 12) && isInt(v.ep, 0, 12) && isStr(v.ans, KV_TEXT_MAX) && isInt(v.ts, 1, 4102444800000)
    && !hasCtl(v.text) && !hasCtl(v.who) && !hasCtl(v.ans)
    && Object.keys(v).length === 8 && ['text', 'who', 'src', 'st', 'w', 'ep', 'ans', 'ts'].every((x) => x in v),
  custom: (k, v) => /^[A-Za-z0-9_-]{1,40}$/.test(k) && v && typeof v === 'object' && !Array.isArray(v)
    && isInt(v.w, 1, 12) && isStr(v.title, 200) && isStr(v.text, KV_TEXT_MAX) && !hasCtl(v.title) && !hasCtl(v.text)
    && Object.keys(v).every((x) => x === 'w' || x === 'title' || x === 'text'),
};
// returns a clean copy of the doc, or null when anything is malformed
function kvClean(doc, nowMs) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return null;
  const out = {};
  const cap = nowMs + KV_FUTURE_SKEW_MS;
  const entry = (e, ok) => {
    if (!e || typeof e !== 'object' || Array.isArray(e) || !isInt(e.t, 1, 4102444800000)) return null;
    const t = Math.min(e.t, cap);
    if (e.d === 1) return Object.keys(e).every((x) => x === 'd' || x === 't') ? { d: 1, t } : null;
    if (!('v' in e) || !ok(e.v) || !Object.keys(e).every((x) => x === 'v' || x === 't')) return null;
    return { v: e.v, t };
  };
  if (doc.start != null) {
    const e = entry(doc.start, (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(Date.parse(v)));
    if (!e || e.d) return null;
    out.start = e;
  }
  for (const sec of KV_SECTIONS) {
    const m = doc[sec];
    if (m == null) continue;
    if (typeof m !== 'object' || Array.isArray(m)) return null;
    const keys = Object.keys(m);
    if (keys.length > KV_MAX_ENTRIES) return null;
    const o = {};
    for (const k of keys) {
      const e = entry(m[k], (v) => KV_RULES[sec](k, v));
      if (!e) return null;
      if (e.d && e.t < nowMs - KV_TOMB_TTL_MS) continue; // drop old tombstones
      o[k] = e;
    }
    out[sec] = o;
  }
  for (const k of Object.keys(doc)) if (k !== 'start' && !KV_SECTIONS.includes(k)) return null;
  return out;
}
// deterministic winner between two entries (commutative): newer t, then tombstone, then larger JSON
function kvPick(a, b) {
  if (!a) return b;
  if (!b) return a;
  if (a.t !== b.t) return a.t > b.t ? a : b;
  if (!!a.d !== !!b.d) return a.d ? a : b;
  return JSON.stringify(a.v) >= JSON.stringify(b.v) ? a : b;
}
function kvMerge(a, b, nowMs) {
  const out = {};
  const s = kvPick(a.start, b.start);
  if (s) out.start = s;
  for (const sec of KV_SECTIONS) {
    const x = a[sec] || {}, y = b[sec] || {};
    const o = {};
    for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) {
      const e = kvPick(x[k], y[k]);
      if (e.d && e.t < nowMs - KV_TOMB_TTL_MS) continue;
      o[k] = e;
    }
    if (Object.keys(o).length) out[sec] = o;
  }
  return out;
}
const kvBytes = (s) => enc.encode(s).length;
// canonical JSON (sorted keys) so an unchanged merge compares equal to what is stored
const kvStr = (o) => JSON.stringify(o, (k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((x) => [x, v[x]])) : v));
async function kvReadBody(req) {
  const cl = Number(req.headers.get('Content-Length') || 0);
  if (cl > KV_MAX_BYTES + 1024) return { tooBig: true };
  let t;
  try { t = await req.text(); } catch { return { bad: true }; }
  if (kvBytes(t) > KV_MAX_BYTES + 1024) return { tooBig: true };
  try { const j = JSON.parse(t); return j && typeof j === 'object' && !Array.isArray(j) ? { body: j } : { bad: true }; } catch { return { bad: true }; }
}
async function roomKv(req, env, u, key) {
  if (!KV_KEYS.has(key)) return fail(req, 'غير موجود.', 404);
  const m = req.method;
  if (m !== 'GET' && m !== 'PUT') return fail(req, 'طريقة غير مسموحة.', 405);
  await ensureKv(env);
  const lim = m === 'GET' ? KV_RATE.get : KV_RATE.put;
  if (!(await rate(env, `kv${m === 'GET' ? 'g' : 'p'}:${u.id}`, lim, KV_RATE.win))) {
    const s = winLeft(KV_RATE.win);
    const r = reply(req, { ok: false, error: 'مزامنة كثيرة في وقت قصير. سنعيد المحاولة بعد قليل.', retry_after: s }, 429);
    r.headers.set('Retry-After', String(s));
    return r;
  }
  const nowMs = Date.now();
  if (m === 'GET') {
    const row = await env.DB.prepare('SELECT v, updated_at FROM room_kv WHERE user_id = ?1 AND k = ?2').bind(u.id, key).first();
    return reply(req, { ok: true, key, v: row ? JSON.parse(row.v) : null, updated_at: row ? row.updated_at : 0, now: nowMs });
  }
  const rb = await kvReadBody(req);
  if (rb.tooBig) return fail(req, 'حجم البيانات أكبر من الحد المسموح (٢٠٠ كيلوبايت).', 413);
  if (rb.bad) return fail(req, 'طلب غير صالح.');
  const incoming = kvClean(rb.body.v, nowMs);
  if (!incoming) return fail(req, 'بيانات غير صالحة.', 400);
  const base = rb.body.base == null ? null : rb.body.base;
  if (base !== null && !isInt(base, 0, 4102444800000)) return fail(req, 'طلب غير صالح.');
  for (let attempt = 0; attempt < 5; attempt++) {
    const row = await env.DB.prepare('SELECT v, updated_at FROM room_kv WHERE user_id = ?1 AND k = ?2').bind(u.id, key).first();
    const cur = row ? JSON.parse(row.v) : {};
    const merged = kvMerge(cur, incoming, nowMs);
    const text = kvStr(merged);
    if (kvBytes(text) > KV_MAX_BYTES) return fail(req, 'حجم البيانات أكبر من الحد المسموح (٢٠٠ كيلوبايت).', 413);
    const curText = row ? kvStr(cur) : null;
    const stale = base !== null && row ? base !== row.updated_at : false;
    if (row && text === curText) return reply(req, { ok: true, key, v: merged, updated_at: row.updated_at, changed: false, merged: stale, now: nowMs });
    if (!row && !Object.keys(merged).length) return reply(req, { ok: true, key, v: merged, updated_at: 0, changed: false, merged: false, now: nowMs });
    const ts = Math.max(nowMs, (row ? row.updated_at : 0) + 1);
    let won;
    if (row) {
      const r = await env.DB.prepare('UPDATE room_kv SET v = ?1, updated_at = ?2 WHERE user_id = ?3 AND k = ?4 AND updated_at = ?5')
        .bind(text, ts, u.id, key, row.updated_at).run();
      won = r.meta && r.meta.changes > 0;
    } else {
      const r = await env.DB.prepare('INSERT INTO room_kv (user_id, k, v, updated_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(user_id, k) DO NOTHING')
        .bind(u.id, key, text, ts).run();
      won = r.meta && r.meta.changes > 0;
    }
    if (won) return reply(req, { ok: true, key, v: merged, updated_at: ts, changed: true, merged: stale, now: nowMs });
  }
  return fail(req, 'تعذّرت المزامنة الآن، سنعيد المحاولة.', 409);
}

async function computeStats(env, t) {
    const d7 = t - 7 * DAY, d30 = t - 30 * DAY;
    const live = '(e.revoked_at IS NULL AND (e.expires_at IS NULL OR e.expires_at > ?1))';
    const [tc, fc, gc, dc, top, unowned, tt, idle, recent] = await Promise.all([
      env.DB.prepare(
        `SELECT COUNT(*) AS total,
          SUM(CASE WHEN COALESCE(room_enabled,0)=1 THEN 1 ELSE 0 END) AS rooms,
          SUM(CASE WHEN COALESCE(room_enabled,0)=0 THEN 1 ELSE 0 END) AS pending,
          SUM(CASE WHEN COALESCE(room_enabled,0)=1 AND room_last_login IS NULL THEN 1 ELSE 0 END) AS never,
          SUM(CASE WHEN room_last_login > ?1 THEN 1 ELSE 0 END) AS a7,
          SUM(CASE WHEN room_last_login > ?2 THEN 1 ELSE 0 END) AS a30
         FROM users`).bind(d7, d30).first(),
      env.DB.prepare(
        `SELECT COUNT(*) AS total, SUM(CASE WHEN active=1 THEN 1 ELSE 0 END) AS active,
          SUM(CASE WHEN kind='paid' THEN 1 ELSE 0 END) AS paid, SUM(CASE WHEN kind='free' THEN 1 ELSE 0 END) AS free FROM files`).first(),
      env.DB.prepare(
        `SELECT COUNT(*) AS ever, SUM(CASE WHEN ${live} THEN 1 ELSE 0 END) AS live,
          SUM(CASE WHEN e.granted_at > ?2 THEN 1 ELSE 0 END) AS g7
         FROM entitlements e`).bind(t, d7).first(),
      env.DB.prepare('SELECT COUNT(*) AS total, SUM(CASE WHEN ts > ?1 THEN 1 ELSE 0 END) AS d7, SUM(CASE WHEN ts > ?2 THEN 1 ELSE 0 END) AS d30 FROM downloads').bind(d7, d30).first(),
      env.DB.prepare(
        `SELECT f.id, f.title, f.kind,
          (SELECT COUNT(*) FROM entitlements e WHERE e.file_id = f.id AND ${live}) AS owners,
          (SELECT COUNT(*) FROM entitlements e WHERE e.file_id = f.id) AS grants_ever,
          (SELECT COUNT(*) FROM downloads d JOIN entitlements e ON e.id = d.entitlement_id WHERE e.file_id = f.id) AS downloads
         FROM files f WHERE f.active = 1 ORDER BY grants_ever DESC, downloads DESC, f.created_at DESC LIMIT 10`).bind(t).all(),
      env.DB.prepare(
        `SELECT f.id, f.title FROM files f WHERE f.active = 1
          AND NOT EXISTS (SELECT 1 FROM entitlements e WHERE e.file_id = f.id) ORDER BY f.created_at DESC LIMIT 20`).all(),
      env.DB.prepare(
        `SELECT u.id, u.name, u.room_last_login AS last_login,
          (SELECT COUNT(*) FROM entitlements e WHERE e.user_id = u.id AND ${live}) AS files,
          (SELECT COUNT(*) FROM downloads d JOIN entitlements e ON e.id = d.entitlement_id WHERE e.user_id = u.id) AS downloads
         FROM users u WHERE COALESCE(u.room_enabled,0)=1
         ORDER BY downloads DESC, files DESC, u.room_last_login DESC LIMIT 10`).bind(t).all(),
      env.DB.prepare(
        `SELECT u.id, u.name, u.room_last_login AS last_login FROM users u
          WHERE COALESCE(u.room_enabled,0)=1
            AND NOT EXISTS (SELECT 1 FROM entitlements e WHERE e.user_id = u.id AND ${live})
          ORDER BY u.created_at DESC LIMIT 20`).bind(t).all(),
      env.DB.prepare(
        `SELECT u.name AS teacher, f.title AS file, e.granted_at AS ts, e.order_ref, e.note
         FROM entitlements e JOIN users u ON u.id = e.user_id JOIN files f ON f.id = e.file_id
         ORDER BY e.granted_at DESC LIMIT 8`).all(),
    ]);
    const n = (v) => Number(v || 0);
  return {
    teachers: { total: n(tc.total), rooms: n(tc.rooms), pending: n(tc.pending), never_logged: n(tc.never), active_7d: n(tc.a7), active_30d: n(tc.a30) },
      files: { total: n(fc.total), active: n(fc.active), paid: n(fc.paid), free: n(fc.free) },
      grants: { ever: n(gc.ever), live: n(gc.live), last_7d: n(gc.g7) },
      downloads: { total: n(dc.total), d7: n(dc.d7), d30: n(dc.d30) },
      top_files: top.results || [], unowned_files: unowned.results || [],
      top_teachers: tt.results || [], idle_teachers: idle.results || [], recent_grants: recent.results || [],
  };
}

async function roomRoutes(req, env, path, url) {
  await ensureRoom(env);
  const m = req.method;
  if (path === '/api/room/login' && m === 'POST') return await roomLogin(req, env);
  const u = await roomFrom(req, env);
  if (!u) return fail(req, 'انتهت الجلسة، ادخل من جديد.', 401);
  await ensureExt(env);
  { const x = await runExt(EXT_ROOM, req, env, path, url, u); if (x) return x; }
  if (path === '/api/room/logout' && m === 'POST') {
    await env.DB.prepare('DELETE FROM room_sessions WHERE token_hash = ?1').bind(u.th).run();
    return reply(req, { ok: true });
  }
  if (path === '/api/room/pin' && m === 'POST') return await roomChangePin(req, env, u);
  if (path === '/api/room/report' && m === 'GET') {
    if (!u.is_partner || u.must_change) return fail(req, 'غير متاح.', 403);
    const st = await computeStats(env, now());
    delete st.recent_grants; delete st.idle_teachers;
    return reply(req, { ok: true, ...st });
  }
  if (path === '/api/room/me' && m === 'GET') {
    const files = u.must_change ? [] : await myFiles(env, u.id);
    return reply(req, {
      ok: true, must_change: !!u.must_change, partner: !!u.is_partner && !u.must_change,
      user: { name: u.name, phone_masked: maskPhone(u.phone) },
      counts: {
        total: files.length,
        expiring_soon: files.filter((f) => f.expiring_soon).length,
        lifetime: files.filter((f) => f.expires_at == null).length,
      },
    });
  }
  if (u.must_change) return reply(req, { ok: false, error: 'يجب تغيير الرمز السري أولاً.', must_change: true }, 403);
  { const kv = /^\/api\/room\/kv\/([A-Za-z0-9_-]{1,40})$/.exec(path); if (kv) return await roomKv(req, env, u, kv[1]); }
  if (path === '/api/room/files' && m === 'GET') return reply(req, { ok: true, files: await myFiles(env, u.id) });
  let d = /^\/api\/room\/download\/([A-Za-z0-9_-]{1,64})$/.exec(path);
  if (d && m === 'GET') return await roomDownload(req, env, u, d[1]);
  if (path === '/api/room/library' && m === 'GET') {
    const r = await env.DB.prepare(
      `SELECT f.id AS file_id, f.title, f.description, f.category, f.size, f.default_days FROM files f
       WHERE f.kind = 'free' AND f.active = 1 AND NOT EXISTS (
         SELECT 1 FROM entitlements e WHERE e.file_id = f.id AND e.user_id = ?1 AND ${VALID_ENT})
       ORDER BY f.created_at DESC LIMIT 200`
    ).bind(u.id, now()).all();
    return reply(req, { ok: true, files: r.results || [] });
  }
  if (path === '/api/room/claim' && m === 'POST') {
    const b = await rj(req);
    const fid = b && typeof b.file_id === 'string' && /^[a-f0-9]{24}$/.test(b.file_id) ? b.file_id : null;
    if (!fid) return fail(req, 'طلب غير صالح.');
    if (!(await rate(env, 'claim:' + u.id, 30, DAY))) return fail(req, 'وصلت للحد اليومي (٣٠ ملفاً). جرّب غداً.', 429);
    const f = await env.DB.prepare("SELECT id, default_days FROM files WHERE id = ?1 AND kind = 'free' AND active = 1").bind(fid).first();
    if (!f) return fail(req, 'هذا الملف غير متاح في المكتبة المجانية.', 404);
    const t = now();
    const own = await env.DB.prepare(
      `SELECT 1 AS x FROM entitlements e WHERE e.user_id = ?1 AND e.file_id = ?3 AND ${VALID_ENT}`
    ).bind(u.id, t, fid).first();
    if (own) return fail(req, 'الملف موجود بالفعل في غرفتك.', 409);
    const exp = f.default_days ? t + f.default_days * DAY : null;
    const g = await grantEnt(env, u.id, fid, exp, 'self', null, null, 'self');
    return reply(req, { ok: true, ent_id: g.id, expires_at: exp });
  }
  return fail(req, 'غير موجود.', 404);
}

// ---- admin routes (admin session already verified by adminRoutes) ----
async function adminRoom(req, env, path, url, ctx) {
  await ensureRoom(env);
  const m = req.method;
  const by = (ctx && ctx.by) || 'admin';
  const t = now();

  if (path === '/api/admin/rf/files' && m === 'GET') {
    const r = await env.DB.prepare(
      `SELECT f.id, f.title, f.description, f.category, f.mime, f.size, f.kind, f.default_days, f.active, f.created_at,
        (SELECT COUNT(*) FROM entitlements e WHERE e.file_id = f.id AND e.revoked_at IS NULL AND (e.expires_at IS NULL OR e.expires_at > ?1)) AS owners,
        (SELECT COUNT(*) FROM downloads d JOIN entitlements e ON e.id = d.entitlement_id WHERE e.file_id = f.id) AS downloads
       FROM files f ORDER BY f.created_at DESC LIMIT 500`
    ).bind(t).all();
    return reply(req, { ok: true, files: r.results || [] });
  }

  if (path === '/api/admin/rf/file' && (m === 'POST' || m === 'PUT')) return await rfUpload(req, env, url);

  if (path === '/api/admin/rf/file/update' && m === 'POST') {
    const b = await rj(req);
    const id = b && typeof b.id === 'string' && /^[a-f0-9]{24}$/.test(b.id) ? b.id : null;
    if (!id) return fail(req, 'طلب غير صالح.');
    const f = await env.DB.prepare('SELECT * FROM files WHERE id = ?1').bind(id).first();
    if (!f) return fail(req, 'الملف غير موجود.', 404);
    const n = { ...f };
    if ('title' in b) { n.title = cleanText(b.title, 120); if (n.title.length < 2) return fail(req, 'اكتب عنوان الملف.'); }
    if ('description' in b) n.description = cleanText(b.description, 500) || null;
    if ('category' in b) n.category = cleanText(b.category, 40) || null;
    if ('kind' in b) { if (b.kind !== 'paid' && b.kind !== 'free') return fail(req, 'نوع الملف غير صحيح.'); n.kind = b.kind; }
    if ('default_days' in b) {
      if (b.default_days === null || b.default_days === '') n.default_days = null;
      else { const dd = toInt(b.default_days, 1, 3650); if (dd == null) return fail(req, 'عدد الأيام غير صحيح.'); n.default_days = dd; }
    }
    if ('active' in b) {
      n.active = b.active ? 1 : 0;
      if (n.active && !f.active && !(await env.FILES.head(f.r2_key))) return fail(req, 'الملف محذوف من التخزين ولا يمكن تفعيله، ارفعه من جديد.', 409);
    }
    await env.DB.prepare('UPDATE files SET title=?1, description=?2, category=?3, kind=?4, default_days=?5, active=?6 WHERE id=?7')
      .bind(n.title, n.description, n.category, n.kind, n.default_days, n.active, id).run();
    await audit(env, 'rf_file_update', id);
    return reply(req, { ok: true });
  }

  if (path === '/api/admin/rf/file/delete' && m === 'POST') {
    const b = await rj(req);
    const id = b && typeof b.id === 'string' && /^[a-f0-9]{24}$/.test(b.id) ? b.id : null;
    if (!id) return fail(req, 'طلب غير صالح.');
    const f = await env.DB.prepare('SELECT r2_key FROM files WHERE id = ?1').bind(id).first();
    if (!f) return fail(req, 'الملف غير موجود.', 404);
    await env.DB.prepare('UPDATE files SET active = 0 WHERE id = ?1').bind(id).run();
    await env.FILES.delete(f.r2_key);
    await audit(env, 'rf_file_delete', id);
    return reply(req, { ok: true });
  }

  if (path === '/api/admin/rf/teachers' && m === 'GET') {
    const q = cleanText(url.searchParams.get('q') || '', 60);
    const like = '%' + q.replace(/[\\%_]/g, (c) => '\\' + c) + '%';
    const r = await env.DB.prepare(
      `SELECT u.id, u.name, u.phone, u.country, u.role, COALESCE(u.room_enabled,0) AS room_enabled,
        CASE WHEN u.pin_hash IS NULL THEN 0 ELSE 1 END AS has_pin, COALESCE(u.must_change,0) AS must_change,
        u.room_last_login AS last_login, COALESCE(u.is_partner,0) AS is_partner,
        (SELECT COUNT(*) FROM entitlements e JOIN files f ON f.id = e.file_id WHERE e.user_id = u.id AND f.active = 1
           AND e.revoked_at IS NULL AND (e.expires_at IS NULL OR e.expires_at > ?1)) AS active_files
       FROM users u
       WHERE (?2 = '' OR u.name LIKE ?3 ESCAPE '\\' OR u.phone LIKE ?3 ESCAPE '\\')
       ORDER BY COALESCE(u.room_enabled,0) DESC, u.created_at DESC LIMIT 300`
    ).bind(t, q, like).all();
    return reply(req, { ok: true, teachers: r.results || [] });
  }

  if ((path === '/api/admin/rf/enable' || path === '/api/admin/rf/pin-reset' || path === '/api/admin/rf/disable') && m === 'POST') {
    const b = await rj(req);
    const uid = b ? toInt(b.user_id, 1, 2147483647) : null;
    if (!uid) return fail(req, 'طلب غير صالح.');
    const u = await env.DB.prepare('SELECT id, pin_hash, room_enabled FROM users WHERE id = ?1').bind(uid).first();
    if (!u) return fail(req, 'المعلم غير موجود.', 404);
    if (path.endsWith('/disable')) {
      await env.DB.prepare('UPDATE users SET room_enabled = 0 WHERE id = ?1').bind(uid).run();
      await revokeSessions(env, uid);
      await audit(env, 'rf_disable', String(uid));
      return reply(req, { ok: true });
    }
    const isReset = path.endsWith('/pin-reset');
    if (isReset && !u.room_enabled) return fail(req, 'فعّل الغرفة أولاً.', 409);
    let temp = null;
    if (isReset || !u.pin_hash) {
      temp = tempPin();
      const h = await makePin(temp);
      await env.DB.prepare('UPDATE users SET pin_hash=?1, pin_salt=?2, must_change=1, pin_fails=0, pin_locked_until=0, room_enabled=1 WHERE id=?3')
        .bind(h.hash, h.salt, uid).run();
      await clearFails(env, (await env.DB.prepare('SELECT phone FROM users WHERE id = ?1').bind(uid).first()).phone);
      await revokeSessions(env, uid);
    } else {
      await env.DB.prepare('UPDATE users SET room_enabled = 1 WHERE id = ?1').bind(uid).run();
    }
    await audit(env, isReset ? 'rf_pin_reset' : 'rf_enable', String(uid));
    return reply(req, { ok: true, temp_pin: temp });
  }

  let d = /^\/api\/admin\/rf\/room\/(\d{1,10})$/.exec(path);
  if (d && m === 'GET') {
    const uid = Number(d[1]);
    const u = await env.DB.prepare('SELECT id, name, phone, country, role, room_enabled FROM users WHERE id = ?1').bind(uid).first();
    if (!u) return fail(req, 'المعلم غير موجود.', 404);
    const r = await env.DB.prepare(
      `SELECT e.id AS ent_id, e.file_id, f.title, f.kind, f.active AS file_active, e.source, e.order_ref, e.note, e.granted_at, e.expires_at, e.revoked_at, e.granted_by,
        (SELECT COUNT(*) FROM downloads d WHERE d.entitlement_id = e.id) AS downloads
       FROM entitlements e JOIN files f ON f.id = e.file_id WHERE e.user_id = ?1 ORDER BY e.granted_at DESC LIMIT 500`
    ).bind(uid).all();
    const ents = (r.results || []).map((x) => ({
      ...x,
      status: x.revoked_at ? 'revoked' : x.expires_at != null && x.expires_at <= t ? 'expired' : 'active',
    }));
    return reply(req, { ok: true, user: u, entitlements: ents });
  }

  if (path === '/api/admin/rf/grant' && m === 'POST') {
    const b = await rj(req);
    if (!b) return fail(req, 'طلب غير صالح.');
    let uid = toInt(b.user_id, 1, 2147483647);
    if (!uid && b.phone) {
      const cp = cleanPhone(b.phone);
      if (cp.err) return fail(req, cp.err);
      const ur = await env.DB.prepare('SELECT id FROM users WHERE phone = ?1').bind(cp.phone).first();
      uid = ur ? ur.id : null;
    }
    if (!uid) return fail(req, 'حدد المعلم (رقم المعلم أو هاتفه).');
    const u = await env.DB.prepare('SELECT id FROM users WHERE id = ?1').bind(uid).first();
    if (!u) return fail(req, 'المعلم غير موجود.', 404);
    const fid = typeof b.file_id === 'string' && /^[a-f0-9]{24}$/.test(b.file_id) ? b.file_id : null;
    const f = fid && (await env.DB.prepare('SELECT id, active FROM files WHERE id = ?1').bind(fid).first());
    if (!f) return fail(req, 'الملف غير موجود.', 404);
    if (!f.active) return fail(req, 'الملف غير مفعّل.', 409);
    let exp;
    if ('days' in b) {
      if (b.days === null) exp = null;
      else { const dd = toInt(b.days, 1, 3650); if (dd == null) return fail(req, 'عدد الأيام يجب أن يكون بين ١ و٣٦٥٠، أو دائم.'); exp = t + dd * DAY; }
    } else if ('expires_at' in b) {
      const ea = toInt(b.expires_at, t + 1, t + 3650 * DAY);
      if (ea == null) return fail(req, 'تاريخ الانتهاء غير صحيح.');
      exp = ea;
    } else return fail(req, 'حدد المدة: عدد الأيام أو دائم.');
    const note = cleanText(b.note, 200) || null;
    const orderRef = cleanText(b.order_ref, 60) || null;
    const g = await grantEnt(env, uid, fid, exp, 'admin', note, orderRef, by);
    await audit(env, 'rf_grant', `u${uid}:f${fid}:${exp == null ? 'lifetime' : exp}`);
    return reply(req, { ok: true, ent_id: g.id, renewed: g.renewed, expires_at: exp });
  }

  if (path === '/api/admin/rf/grant-all' && m === 'POST') {
    const b = await rj(req);
    if (!b) return fail(req, 'طلب غير صالح.');
    const fid = typeof b.file_id === 'string' && /^[a-f0-9]{24}$/.test(b.file_id) ? b.file_id : null;
    const f = fid && (await env.DB.prepare('SELECT id, active FROM files WHERE id = ?1').bind(fid).first());
    if (!f) return fail(req, 'الملف غير موجود.', 404);
    if (!f.active) return fail(req, 'الملف غير مفعّل.', 409);
    let exp;
    if ('days' in b) {
      if (b.days === null) exp = null;
      else { const dd = toInt(b.days, 1, 3650); if (dd == null) return fail(req, 'عدد الأيام يجب أن يكون بين ١ و٣٦٥٠، أو دائم.'); exp = t + dd * DAY; }
    } else return fail(req, 'حدد المدة: عدد الأيام أو دائم.');
    const note = cleanText(b.note, 200) || null;
    // 1) people whose earlier grant already lapsed get it renewed; 2) people without any live grant get a new one;
    // people who still hold a valid grant are left alone (their expiry is never overwritten).
    const upd = await env.DB.prepare(
      `UPDATE entitlements SET expires_at = ?1, granted_at = ?2, source = 'admin', note = COALESCE(?3, note), granted_by = ?4
       WHERE file_id = ?5 AND revoked_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ?2
         AND user_id IN (SELECT id FROM users WHERE COALESCE(room_enabled,0) = 1)`
    ).bind(exp, t, note, by, fid).run();
    const ins = await env.DB.prepare(
      `INSERT INTO entitlements (id, user_id, file_id, source, order_ref, note, granted_at, expires_at, revoked_at, granted_by)
       SELECT lower(hex(randomblob(12))), u.id, ?1, 'admin', NULL, ?2, ?3, ?4, NULL, ?5 FROM users u
       WHERE COALESCE(u.room_enabled,0) = 1
         AND NOT EXISTS (SELECT 1 FROM entitlements e WHERE e.user_id = u.id AND e.file_id = ?1 AND e.revoked_at IS NULL)`
    ).bind(fid, note, t, exp, by).run();
    const rooms = await env.DB.prepare('SELECT COUNT(*) AS n FROM users WHERE COALESCE(room_enabled,0) = 1').first();
    const granted = ((ins.meta && ins.meta.changes) || 0) + ((upd.meta && upd.meta.changes) || 0);
    await audit(env, 'rf_grant_all', `f${fid}:${exp == null ? 'lifetime' : exp}:n${granted}`);
    return reply(req, { ok: true, rooms: rooms.n, granted, already_had: Math.max(0, rooms.n - granted), expires_at: exp });
  }

  if (path === '/api/admin/rf/partner' && m === 'POST') {
    const b = await rj(req);
    const uid = b && toInt(b.user_id, 1, 2147483647);
    if (!uid) return fail(req, 'حدد المعلم.');
    const r = await env.DB.prepare('UPDATE users SET is_partner = ?1 WHERE id = ?2').bind(b.on ? 1 : 0, uid).run();
    if (!(r.meta && r.meta.changes > 0)) return fail(req, 'المعلم غير موجود.', 404);
    await audit(env, 'rf_partner', `u${uid}:${b.on ? 'on' : 'off'}`);
    return reply(req, { ok: true, is_partner: b.on ? 1 : 0 });
  }

  if (path === '/api/admin/rf/revoke' && m === 'POST') {
    const b = await rj(req);
    const id = b && typeof b.ent_id === 'string' && /^[a-f0-9]{24}$/.test(b.ent_id) ? b.ent_id : null;
    if (!id) return fail(req, 'طلب غير صالح.');
    const r = await env.DB.prepare('UPDATE entitlements SET revoked_at = ?1 WHERE id = ?2 AND revoked_at IS NULL').bind(t, id).run();
    if (!r.meta.changes) return fail(req, 'غير موجود أو ملغى بالفعل.', 404);
    await audit(env, 'rf_revoke', id);
    return reply(req, { ok: true });
  }

  if (path === '/api/admin/rf/extend' && m === 'POST') {
    const b = await rj(req);
    const id = b && typeof b.ent_id === 'string' && /^[a-f0-9]{24}$/.test(b.ent_id) ? b.ent_id : null;
    if (!id || !('days' in b)) return fail(req, 'طلب غير صالح.');
    const e = await env.DB.prepare('SELECT expires_at, revoked_at FROM entitlements WHERE id = ?1').bind(id).first();
    if (!e) return fail(req, 'غير موجود.', 404);
    if (e.revoked_at) return fail(req, 'هذا المنح ملغى، امنح الملف من جديد.', 409);
    let exp;
    if (b.days === null) exp = null;
    else {
      const dd = toInt(b.days, 1, 3650);
      if (dd == null) return fail(req, 'عدد الأيام يجب أن يكون بين ١ و٣٦٥٠، أو دائم.');
      const from = e.expires_at != null && e.expires_at > t ? e.expires_at : t; // extend from current expiry, or from now if already expired
      exp = from + dd * DAY;
    }
    await env.DB.prepare('UPDATE entitlements SET expires_at = ?1 WHERE id = ?2').bind(exp, id).run();
    await audit(env, 'rf_extend', `${id}:${exp == null ? 'lifetime' : exp}`);
    return reply(req, { ok: true, expires_at: exp });
  }

  if (path === '/api/admin/rf/stats' && m === 'GET') return reply(req, { ok: true, ...(await computeStats(env, t)) });

  if (path === '/api/admin/rf/summary' && m === 'GET') {
    const [tr, fl, ae, es, dl] = await Promise.all([
      env.DB.prepare('SELECT COUNT(*) AS n FROM users WHERE room_enabled = 1').first(),
      env.DB.prepare('SELECT COUNT(*) AS n FROM files WHERE active = 1').first(),
      env.DB.prepare('SELECT COUNT(*) AS n FROM entitlements WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?1)').bind(t).first(),
      env.DB.prepare('SELECT COUNT(*) AS n FROM entitlements WHERE revoked_at IS NULL AND expires_at > ?1 AND expires_at <= ?2').bind(t, t + SOON).first(),
      env.DB.prepare('SELECT COUNT(*) AS n FROM downloads WHERE ts > ?1').bind(t - SOON).first(),
    ]);
    return reply(req, { ok: true, teachers_with_rooms: tr.n, files: fl.n, active_entitlements: ae.n, expiring_7d: es.n, downloads_7d: dl.n });
  }

  return fail(req, 'غير موجود.', 404);
}

function maxUploadBytes(env) {
  const mb = Number(env.MAX_UPLOAD_MB);
  return Math.floor((Number.isFinite(mb) && mb > 0 ? Math.min(mb, 100) : MAX_UPLOAD_MB_DEFAULT) * 1024 * 1024);
}
function safeUploadName(raw) {
  let n = String(raw || '');
  try { n = decodeURIComponent(n); } catch { /* keep raw */ }
  n = n.normalize('NFC').split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f]/g, '').trim();
  const dot = n.lastIndexOf('.');
  const ext = dot > 0 ? n.slice(dot + 1).toLowerCase() : '';
  const stem = (dot > 0 ? n.slice(0, dot) : n).replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50) || 'file';
  return { ext, stem };
}
async function rfUpload(req, env, url) {
  const max = maxUploadBytes(env);
  const clh = req.headers.get('Content-Length');
  const len = clh ? Number(clh) : NaN;
  if (!Number.isInteger(len)) return fail(req, 'حجم الملف غير معروف.', 411);
  if (len <= 0) return fail(req, 'الملف فارغ.');
  if (len > max) return fail(req, `الملف كبير جداً (الحد ${Math.floor(max / 1048576)} ميجابايت).`, 413);
  const title = cleanText(url.searchParams.get('title'), 120);
  if (title.length < 2) return fail(req, 'اكتب عنوان الملف.');
  const kind = url.searchParams.get('kind') || 'paid';
  if (kind !== 'paid' && kind !== 'free') return fail(req, 'نوع الملف غير صحيح.');
  const ddRaw = url.searchParams.get('default_days');
  let dd = null;
  if (ddRaw && ddRaw !== 'null') { dd = toInt(ddRaw, 1, 3650); if (dd == null) return fail(req, 'عدد الأيام غير صحيح.'); }
  const { ext, stem } = safeUploadName(req.headers.get('X-Filename'));
  const mime = MIME_BY_EXT[ext];
  if (!mime) return fail(req, 'نوع الملف غير مسموح. المسموح: ' + Object.keys(MIME_BY_EXT).join(', '), 415);
  const description = cleanText(url.searchParams.get('description'), 500) || null;
  const category = cleanText(url.searchParams.get('category'), 40) || null;
  const key = `f/${randHex(8)}-${stem}.${ext}`;
  const obj = await env.FILES.put(key, req.body, { httpMetadata: { contentType: mime } });
  if (!obj || obj.size <= 0 || obj.size > max) {
    await env.FILES.delete(key);
    return fail(req, 'تعذّر رفع الملف.', 413);
  }
  const id = randHex(12);
  try {
    await env.DB.prepare(
      'INSERT INTO files (id, title, description, category, r2_key, mime, size, kind, default_days, active, created_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,1,?10)'
    ).bind(id, title, description, category, key, mime, obj.size, kind, dd, now()).run();
  } catch (e) {
    await env.FILES.delete(key);
    throw e;
  }
  await audit(env, 'rf_file_upload', id);
  return reply(req, { ok: true, id, size: obj.size, mime });
}

export default {
  async scheduled(event, env, ctx) {
    await ensureExt(env);
    for (const f of EXT_SCHEDULED) ctx.waitUntil(f(env, event).catch((e) => console.error('cron', e && e.message)));
  },
  async fetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(req) });
    try {
      if (EXT_PRE.length) { await ensureExt(env); const x = await runExt(EXT_PRE, req, env, path, url); if (x) return x; }
      if (path === '/' || path === '/api') return reply(req, { ok: true, service: 'anglomania-edu-api' });
      if (path === '/api/sessions' && req.method === 'GET') {
        const r = await env.DB.prepare('SELECT id, title, starts_at, link, note FROM sessions WHERE starts_at > ?1 ORDER BY starts_at ASC LIMIT 20')
          .bind(now() - 3 * 3600).all();
        return reply(req, { ok: true, sessions: r.results || [] });
      }
      if (path === '/api/register' && req.method === 'POST') return await register(req, env);
      if (path === '/api/admin/login' && req.method === 'POST') return await adminLogin(req, env);
      if (path.startsWith('/api/admin/')) return await adminRoutes(req, env, path, url);
      if (path.startsWith('/api/room/')) return await roomRoutes(req, env, path, url);
      if (path === '/api/me' && req.method === 'GET') {
        const u = await userFrom(req, env);
        return u ? reply(req, { ok: true, user: { name: u.name, country: u.country, role: u.role } }) : fail(req, 'غير مسجّل.', 401);
      }
      if (path === '/api/ask' && req.method === 'POST') {
        const u = await userFrom(req, env);
        return u ? await ask(req, env, u) : fail(req, 'سجّل أولاً لتسأل.', 401);
      }
      if (path === '/api/asks' && req.method === 'GET') {
        const u = await userFrom(req, env);
        return u ? await myAsks(req, env, u, url) : fail(req, 'غير مسجّل.', 401);
      }
      { await ensureExt(env); const x = await runExt(EXT_PUBLIC, req, env, path, url); if (x) return x; }
      return fail(req, 'غير موجود.', 404);
    } catch (e) {
      console.error('worker error', e && e.message);
      if (/no such (table|column)/i.test(String((e && e.message) || ''))) {
        return fail(req, 'قاعدة البيانات تحتاج تحديثاً، تواصل مع الإدارة.', 503);
      }
      return fail(req, 'خطأ في الخادم، حاول بعد قليل.', 500);
    }
  },
};

// ======== ext-commerce.js ========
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

// ======== ext-notify.js ========
// ext-notify.js (agent H) — follow-ups & expiring entitlements for the admin "متابعة" tab. Read-only; no migrations.
const NTF_LIMIT = 200;
EXT_ADMIN.push(async (req, env, path, url) => {
  if (req.method !== 'GET') return null;
  if (path === '/api/admin/rf/expiring') {
    const d = toInt(url.searchParams.get('days') || '14', 1, 90);
    if (d == null) return fail(req, 'عدد الأيام يجب أن يكون بين ١ و٩٠.');
    const t = now();
    const r = await env.DB.prepare(
      `SELECT e.id AS ent_id, e.user_id, u.name, u.phone, e.file_id, f.title, e.expires_at
       FROM entitlements e
       JOIN users u ON u.id = e.user_id
       JOIN files f ON f.id = e.file_id
       WHERE e.revoked_at IS NULL AND e.expires_at IS NOT NULL AND e.expires_at > ?1 AND e.expires_at <= ?2
         AND f.active = 1 AND u.room_enabled = 1
       ORDER BY e.expires_at ASC, e.id ASC LIMIT ?3`
    ).bind(t, t + d * DAY, NTF_LIMIT).all();
    return reply(req, { ok: true, items: r.results || [] });
  }
  if (path === '/api/admin/rf/followups') {
    const t = now();
    const [nl, idle, pend] = await Promise.all([
      env.DB.prepare(
        `SELECT u.id, u.name, u.phone, u.created_at FROM users u
         WHERE u.room_enabled = 1 AND u.room_last_login IS NULL
         ORDER BY u.created_at DESC, u.id DESC LIMIT ?1`).bind(NTF_LIMIT).all(),
      env.DB.prepare(
        `SELECT u.id, u.name, u.phone FROM users u
         WHERE u.room_enabled = 1
           AND NOT EXISTS (SELECT 1 FROM entitlements e WHERE e.user_id = u.id AND e.revoked_at IS NULL AND (e.expires_at IS NULL OR e.expires_at > ?1))
         ORDER BY u.created_at DESC, u.id DESC LIMIT ?2`).bind(t, NTF_LIMIT).all(),
      env.DB.prepare(
        `SELECT u.id, u.name, u.phone, u.created_at FROM users u
         WHERE COALESCE(u.room_enabled, 0) = 0 AND u.created_at > ?1
         ORDER BY u.created_at DESC, u.id DESC LIMIT ?2`).bind(t - 30 * DAY, NTF_LIMIT).all(),
    ]);
    return reply(req, { ok: true, never_logged: nl.results || [], idle_rooms: idle.results || [], pending_activation: pend.results || [] });
  }
  return null;
});

// ======== ext-ops.js ========

// ======================= ext-ops.js — backups, audit log, download cap, health (agent E) =======================
const OPS_BACKUP_KEEP = 30;
const OPS_PART_BYTES = 12 * 1024 * 1024;   // uncompressed bytes per backup part (compressed copy is held in memory)
const OPS_PAGE = 1000;
const OPS_SKIP_TABLES = new Set(['rate_limits', 'room_sessions', 'admin_sessions']);
const OPS_KEY_RE = /^backups\/(\d{4}-\d{2}-\d{2})(\.part(\d{1,3}))?\.ndjson\.gz$/;
const opsStaff = (ctx) => !!ctx && ctx.role === 'staff';
const opsDeny = (req) => fail(req, 'غير مصرّح لك بهذا الإجراء.', 403);

EXT_ENSURE.push(async (env) => {
  for (const q of [
    'CREATE INDEX IF NOT EXISTS ops_dl_ent_ts ON downloads (entitlement_id, ts)',
    'CREATE INDEX IF NOT EXISTS ops_ent_user ON entitlements (user_id)',
  ]) { try { await env.DB.prepare(q).run(); } catch (e) { /* table missing or index exists: harmless */ } }
});

function opsCairoDate(t) {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Riyadh', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(t * 1000));
  return p; // YYYY-MM-DD
}
function opsCairoMidnight(t) {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Riyadh', hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(t * 1000));
  const g = (k) => Number((parts.find((x) => x.type === k) || {}).value) % 24 || 0;
  return t - (g('hour') * 3600 + g('minute') * 60 + g('second'));
}
const opsQ = (n) => '"' + String(n).replace(/"/g, '""') + '"';

async function opsTables(env) {
  const r = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all();
  return (r.results || []).map((x) => x.name)
    .filter((n) => !n.startsWith('sqlite_') && !n.startsWith('_cf_') && !OPS_SKIP_TABLES.has(n));
}

// gzip sink: write strings, finish() -> Uint8Array. A reader pumps concurrently so write() never stalls.
function opsGzipSink() {
  const cs = new CompressionStream('gzip');
  const w = cs.writable.getWriter();
  const chunks = []; let size = 0;
  const pump = (async () => {
    const rd = cs.readable.getReader();
    for (;;) { const { done, value } = await rd.read(); if (done) break; chunks.push(value); size += value.length; }
  })();
  const te = new TextEncoder();
  return {
    write: (s) => w.write(te.encode(s)),
    async finish() {
      await w.close(); await pump;
      const out = new Uint8Array(size); let o = 0;
      for (const c of chunks) { out.set(c, o); o += c.length; }
      return out;
    },
  };
}

async function opsPageRows(env, table, state) {
  // keyset on rowid (fast, stable); falls back to OFFSET for WITHOUT ROWID tables
  if (!state.noRowid) {
    try {
      const r = await env.DB.prepare(`SELECT rowid AS __rid, * FROM ${opsQ(table)} WHERE rowid > ?1 ORDER BY rowid LIMIT ${OPS_PAGE}`).bind(state.last).all();
      const rows = r.results || [];
      if (rows.length) state.last = rows[rows.length - 1].__rid;
      for (const x of rows) delete x.__rid;
      return rows;
    } catch (e) { state.noRowid = true; state.off = 0; }
  }
  const r = await env.DB.prepare(`SELECT * FROM ${opsQ(table)} LIMIT ${OPS_PAGE} OFFSET ?1`).bind(state.off).all();
  const rows = r.results || [];
  state.off += rows.length;
  return rows;
}

async function opsRunBackup(env) {
  const ts = now(), date = opsCairoDate(ts);
  const tables = await opsTables(env);
  const counts = {};
  for (const t of tables) counts[t] = Number((await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${opsQ(t)}`).first()).n) || 0;
  const header = { v: 1, ts, date, tables: counts };
  const written = []; let part = 1, sink = null, bytes = 0, total = 0;
  const open = async () => { sink = opsGzipSink(); bytes = 0; await sink.write(JSON.stringify({ ...header, part }) + '\n'); };
  const close = async () => {
    if (!sink) return;
    const data = await sink.finish(); sink = null;
    written.push({ part, data });
    part++;
  };
  await open();
  for (const t of tables) {
    const st = { last: -9007199254740991, off: 0, noRowid: false };
    for (;;) {
      const rows = await opsPageRows(env, t, st);
      if (!rows.length) break;
      for (const r of rows) {
        const line = JSON.stringify({ t, r }) + '\n';
        if (bytes > OPS_PART_BYTES) { await close(); await open(); }
        await sink.write(line); bytes += line.length; total++;
      }
      if (rows.length < OPS_PAGE) break;
    }
  }
  await close();
  const keys = [];
  for (const w of written) {
    const key = `backups/${date}${written.length > 1 ? '.part' + w.part : ''}.ndjson.gz`;
    await env.FILES.put(key, w.data, { httpMetadata: { contentType: 'application/gzip' } });
    keys.push({ key, size: w.data.length });
  }
  // remove stale same-day objects from an earlier run with a different part layout
  const keep = new Set(keys.map((k) => k.key));
  const all = await opsListBackups(env);
  for (const b of all) if (b.date === date && !keep.has(b.key)) await env.FILES.delete(b.key);
  const pruned = await opsPrune(env);
  return { date, keys, rows: total, tables: counts, pruned };
}

async function opsListBackups(env) {
  const out = []; let cursor;
  for (let i = 0; i < 50; i++) {
    const r = await env.FILES.list({ prefix: 'backups/', cursor, limit: 1000 });
    for (const o of r.objects || []) {
      const m = OPS_KEY_RE.exec(o.key);
      if (!m) continue; // never touch anything that is not one of our backup files
      const up = o.uploaded instanceof Date ? Math.floor(o.uploaded.getTime() / 1000) : Math.floor(new Date(o.uploaded || m[1]).getTime() / 1000);
      out.push({ key: o.key, size: o.size, ts: up || 0, date: m[1], part: m[3] ? Number(m[3]) : 0 });
    }
    if (!r.truncated) break;
    cursor = r.cursor;
  }
  out.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : a.part - b.part));
  return out;
}

async function opsPrune(env) {
  const all = await opsListBackups(env);
  const dates = [...new Set(all.map((b) => b.date))].sort().reverse();
  const old = new Set(dates.slice(OPS_BACKUP_KEEP));
  let n = 0;
  for (const b of all) if (old.has(b.date)) { await env.FILES.delete(b.key); n++; }
  return n;
}

EXT_SCHEDULED.push(async (env, event) => {
  try {
    const r = await opsRunBackup(env);
    await audit(env, 'backup_auto', `${r.date}:${r.rows}`);
  } catch (e) {
    console.error('backup failed', e && e.message);
    try { await audit(env, 'backup_fail', String((e && e.message) || e).slice(0, 120)); } catch (_) { /* ignore */ }
  }
});

// ---- admin routes (owner only) ----
EXT_ADMIN.push(async (req, env, path, url, ctx) => {
  if (!path.startsWith('/api/admin/rf/')) return null;
  const m = req.method;
  const mine = (path === '/api/admin/rf/backups' && m === 'GET') || (path === '/api/admin/rf/backup/run' && m === 'POST')
    || (path === '/api/admin/rf/backup/download' && m === 'GET') || (path === '/api/admin/rf/audit' && m === 'GET')
    || (path === '/api/admin/rf/health' && m === 'GET');
  if (!mine) return null;
  if (opsStaff(ctx)) return opsDeny(req);

  if (path === '/api/admin/rf/backups') {
    const list = await opsListBackups(env);
    return reply(req, { ok: true, backups: list.map((b) => ({ key: b.key, size: b.size, ts: b.ts })) });
  }
  if (path === '/api/admin/rf/backup/run') {
    if (!(await rate(env, 'opsbk', 3, 3600))) return fail(req, 'عدد محاولات النسخ كثير، جرّب بعد ساعة.', 429);
    try {
      const r = await opsRunBackup(env);
      await audit(env, 'backup_manual', `${r.date}:${r.rows}`);
      return reply(req, { ok: true, date: r.date, keys: r.keys, rows: r.rows, size: r.keys.reduce((a, k) => a + k.size, 0), pruned: r.pruned });
    } catch (e) {
      try { await audit(env, 'backup_fail', String((e && e.message) || e).slice(0, 120)); } catch (_) { /* ignore */ }
      return fail(req, 'تعذّر إنشاء النسخة الاحتياطية.', 500);
    }
  }
  if (path === '/api/admin/rf/backup/download') {
    const key = url.searchParams.get('key') || '';
    if (!key.startsWith('backups/') || key.includes('..') || !OPS_KEY_RE.test(key)) return fail(req, 'مفتاح غير صالح.', 400);
    const obj = await env.FILES.get(key);
    if (!obj) return fail(req, 'النسخة غير موجودة.', 404);
    return new Response(obj.body, {
      status: 200,
      headers: {
        'Content-Type': 'application/gzip',
        'Content-Length': String(obj.size),
        'Content-Disposition': `attachment; filename="anglomania-${key.slice(8).replace(/[^A-Za-z0-9._-]/g, '_')}"`,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        ...cors(req),
      },
    });
  }
  if (path === '/api/admin/rf/audit') {
    const limit = toInt(url.searchParams.get('limit'), 1, 200) || 100;
    const offset = toInt(url.searchParams.get('offset'), 0, 1000000) || 0;
    const r = await env.DB.prepare('SELECT ts, action, ref FROM audit_log ORDER BY ts DESC, rowid DESC LIMIT ?1 OFFSET ?2').bind(limit + 1, offset).all();
    const rows = r.results || [];
    return reply(req, { ok: true, rows: rows.slice(0, limit).map((x) => ({ ts: x.ts, action: x.action, ref: x.ref })), more: rows.length > limit });
  }
  // health
  const cap = opsCap(env);
  const t = now();
  const names = new Set(await opsTables(env));
  const tables = {};
  for (const n of ['users', 'files', 'entitlements', 'downloads', 'orders', 'payments', 'expenses', 'asks', 'sessions', 'room_kv', 'audit_log']) {
    if (names.has(n)) tables[n] = Number((await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${opsQ(n)}`).first()).n) || 0;
  }
  const d24 = await env.DB.prepare('SELECT COUNT(*) AS n FROM downloads WHERE ts > ?1').bind(t - DAY).first();
  const top = await env.DB.prepare(
    `SELECT u.id AS user_id, u.name AS name, COUNT(*) AS n FROM downloads d JOIN entitlements e ON e.id = d.entitlement_id JOIN users u ON u.id = e.user_id
     WHERE d.ts > ?1 GROUP BY u.id ORDER BY n DESC LIMIT 3`
  ).bind(t - DAY).all();
  const bk = await opsListBackups(env);
  const last = bk[0] ? { key: bk[0].key, ts: bk[0].ts, size: bk[0].size } : null;
  let dbSize = null;
  try { const x = await env.DB.prepare('SELECT 1').run(); dbSize = (x.meta && x.meta.size_after) || null; } catch (e) { /* hint only */ }
  return reply(req, {
    ok: true, tables, cap, db_size: dbSize, last_backup: last, backups_count: new Set(bk.map((b) => b.date)).size,
    downloads_24h: Number(d24.n) || 0,
    top: (top.results || []).map((x) => ({ user_id: x.user_id, name: x.name, count: x.n, high: x.n > cap / 2 })),
  });
});

// ---- daily download cap (teacher download path only) ----
const opsCap = (env) => Number(env.DAILY_DL_CAP) || 40;
EXT_ROOM.push(async (req, env, path, url, u) => {
  if (req.method !== 'GET' || u.must_change) return null;
  const d = /^\/api\/room\/download\/([A-Za-z0-9_-]{1,64})$/.exec(path);
  if (!d) return null;
  const since = opsCairoMidnight(now());
  const r = await env.DB.prepare(
    'SELECT COUNT(*) AS n FROM downloads d JOIN entitlements e ON e.id = d.entitlement_id WHERE e.user_id = ?1 AND d.ts >= ?2'
  ).bind(u.id, since).first();
  if ((Number(r && r.n) || 0) >= opsCap(env)) {
    return reply(req, { ok: false, error: 'وصلت إلى الحد اليومي للتحميل، جرّب غداً أو تواصل مع الإدارة.' }, 429);
  }
  return null;
});

// ======== ext-orders.js ========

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

// ======== ext-reviews.js ========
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

// ======== ext-roles.js ========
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

// ======== ext-salla.js ========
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

// ======== ext-stamp.js ========
// =====================================================================
// ext-stamp.js — per-buyer stamp on every downloaded PDF. Prefix: sx.
// Off by default (store setting stamp_mode = 'off'). Needs the vendored pdf-lib, which is only present in the
// build `worker-with-stamp.js` (api/build.py). In the plain `worker.js` this hook returns null and the original file is served.
// Stamp = small Latin footer line on every page: licensed phone + order id + ent id; plus PDF metadata. Arabic is deliberately avoided
// (pdf-lib cannot shape Arabic); the phone number and order id identify the buyer unambiguously.
// CPU note: stamping a 50-page PDF takes a few hundred ms of CPU, so it needs the Workers paid plan.
// =====================================================================
const SX_MAX_BYTES = 20 * 1024 * 1024;
async function stStampHook(env, obj, info) {
  if (typeof PDFLib === 'undefined' || !PDFLib.PDFDocument) return null;
  if (!obj || obj.size > SX_MAX_BYTES) return null;
  let mode = 'off';
  try { const r = await env.DB.prepare("SELECT v FROM store_settings WHERE k = 'stamp_mode'").first(); if (r) mode = JSON.parse(r.v); } catch (e) { /* table not there yet */ }
  if (mode !== 'worker') return null;
  const bytes = new Uint8Array(await obj.arrayBuffer());
  const pdf = await PDFLib.PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
  const font = await pdf.embedFont(PDFLib.StandardFonts.Helvetica);
  const safe = (s) => String(s || '').replace(/[^\x20-\x7E]/g, '').slice(0, 40);
  const text = `Licensed to +${safe(info.phone)}  |  Order ${safe(info.order) || '-'}  |  Anglomania Edu - not for resale or sharing`;
  const size = 6.5;
  for (const page of pdf.getPages()) {
    const { width } = page.getSize();
    const w = font.widthOfTextAtSize(text, size);
    page.drawText(text, { x: Math.max(8, (width - w) / 2), y: 6, size, font, color: PDFLib.rgb(0.42, 0.42, 0.42), opacity: 0.85 });
  }
  pdf.setSubject('AE:' + safe(info.order) + ':' + safe(info.ent));
  pdf.setKeywords([safe(info.phone)]);
  return await pdf.save();
}

// ======== ext-store.js ========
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
