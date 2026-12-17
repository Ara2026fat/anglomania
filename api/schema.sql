-- Anglomania Edu (Saudi) — base D1 tables. Run ONCE in the D1 console (safe to re-run).
-- Everything else (orders, payments, store, Salla, review slots, extra columns) the Worker creates by itself.
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, phone TEXT UNIQUE, country TEXT, role TEXT,
  created_at INTEGER, last_seen INTEGER);
CREATE TABLE IF NOT EXISTS user_tokens (token_hash TEXT PRIMARY KEY, user_id INTEGER, created_at INTEGER);
CREATE TABLE IF NOT EXISTS room_sessions (token_hash TEXT PRIMARY KEY, user_id INTEGER, created_at INTEGER, expires_at INTEGER);
CREATE TABLE IF NOT EXISTS admin_sessions (token_hash TEXT PRIMARY KEY, expires_at INTEGER);
CREATE TABLE IF NOT EXISTS files (
  id TEXT PRIMARY KEY, title TEXT, description TEXT, category TEXT, r2_key TEXT, mime TEXT, size INTEGER,
  kind TEXT, default_days INTEGER, active INTEGER DEFAULT 1, created_at INTEGER);
CREATE TABLE IF NOT EXISTS entitlements (
  id TEXT PRIMARY KEY, user_id INTEGER, file_id TEXT, source TEXT, order_ref TEXT, note TEXT,
  granted_at INTEGER, expires_at INTEGER, revoked_at INTEGER, granted_by TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS ux_ent_active ON entitlements(user_id, file_id) WHERE revoked_at IS NULL;
CREATE TABLE IF NOT EXISTS downloads (entitlement_id TEXT, ts INTEGER);
CREATE INDEX IF NOT EXISTS idx_dl_ent ON downloads(entitlement_id);
CREATE TABLE IF NOT EXISTS audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, action TEXT, ref TEXT);
CREATE TABLE IF NOT EXISTS rate_limits (k TEXT, win INTEGER, n INTEGER, PRIMARY KEY (k, win));
CREATE TABLE IF NOT EXISTS sessions (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, starts_at INTEGER, link TEXT, note TEXT, created_at INTEGER);
CREATE TABLE IF NOT EXISTS asks (
  id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, body TEXT, answer TEXT, answered_at INTEGER,
  seen INTEGER DEFAULT 0, hidden INTEGER DEFAULT 0, created_at INTEGER);
