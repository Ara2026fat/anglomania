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
