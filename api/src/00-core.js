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
