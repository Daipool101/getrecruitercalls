-- Payments (Zoho hosted checkout), secure Naukri details, token cache. The Worker also creates these itself
-- (src/payments.js → ensurePaySchema), so applying this migration is optional.
CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  lead_id INTEGER NOT NULL, session_id TEXT NOT NULL UNIQUE, plan TEXT NOT NULL, amount_inr INTEGER NOT NULL,
  mode TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'created', payment_id TEXT, paid_at TEXT, confirmed_by TEXT, updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_payments_lead ON payments (lead_id, created_at);

CREATE TABLE IF NOT EXISTS naukri_access (
  lead_id INTEGER PRIMARY KEY,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')), updated_at TEXT,
  login TEXT NOT NULL, secret_enc TEXT, details TEXT, work_done_at TEXT, delete_after TEXT, deleted_at TEXT, view_log TEXT
);

CREATE TABLE IF NOT EXISTS app_kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, exp INTEGER);

ALTER TABLE leads ADD COLUMN paid_at TEXT;
ALTER TABLE leads ADD COLUMN paid_amount INTEGER;
ALTER TABLE leads ADD COLUMN payment_id TEXT;
ALTER TABLE leads ADD COLUMN welcome_at TEXT;
