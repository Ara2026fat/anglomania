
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
