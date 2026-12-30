-- FF Shop D1 (SQLite) Schema
-- MVP: Selective Free Fire accounts, email auth, atomic 10m reservation,
-- SePay VietQR direct checkout, coupons, RBAC (customer/ctv/admin), audit logs.

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  display_name TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT 'customer' CHECK (role IN ('customer', 'ctv', 'admin')),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_users_role ON users(role);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf_token TEXT NOT NULL,
  ip_hash TEXT NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT '',
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS accounts_stock (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  price_vnd INTEGER NOT NULL CHECK (price_vnd >= 1000),
  original_price_vnd INTEGER CHECK (original_price_vnd IS NULL OR original_price_vnd >= price_vnd),
  rank_name TEXT NOT NULL DEFAULT '',
  level INTEGER NOT NULL DEFAULT 1 CHECK (level >= 1),
  skin_count INTEGER NOT NULL DEFAULT 0 CHECK (skin_count >= 0),
  gun_skins TEXT NOT NULL DEFAULT '',
  characters TEXT NOT NULL DEFAULT '',
  login_type TEXT NOT NULL CHECK (login_type IN ('Garena', 'Facebook', 'Google', 'VK')),
  images_json TEXT NOT NULL DEFAULT '[]',
  credentials_enc TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'available' CHECK (status IN ('available', 'reserved', 'sold', 'disabled')),
  reserved_by_order_id TEXT,
  reserved_until INTEGER NOT NULL DEFAULT 0,
  sold_at INTEGER,
  created_by TEXT REFERENCES users(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_accounts_status_res ON accounts_stock(status, reserved_until);
CREATE INDEX IF NOT EXISTS idx_accounts_price ON accounts_stock(price_vnd);
CREATE INDEX IF NOT EXISTS idx_accounts_login_type ON accounts_stock(login_type);
CREATE INDEX IF NOT EXISTS idx_accounts_created_by ON accounts_stock(created_by);

CREATE TABLE IF NOT EXISTS coupons (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  discount_type TEXT NOT NULL CHECK (discount_type IN ('percent', 'fixed')),
  discount_value INTEGER NOT NULL CHECK (discount_value > 0),
  min_order_vnd INTEGER NOT NULL DEFAULT 0 CHECK (min_order_vnd >= 0),
  max_discount_vnd INTEGER NOT NULL DEFAULT 0 CHECK (max_discount_vnd >= 0),
  usage_limit INTEGER NOT NULL DEFAULT 0 CHECK (usage_limit >= 0),
  used_count INTEGER NOT NULL DEFAULT 0 CHECK (used_count >= 0),
  starts_at INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_by TEXT REFERENCES users(id),
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_coupons_active ON coupons(is_active, code);

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  order_code TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(id),
  account_id TEXT NOT NULL REFERENCES accounts_stock(id),
  account_code TEXT NOT NULL,
  account_title TEXT NOT NULL,
  subtotal_vnd INTEGER NOT NULL CHECK (subtotal_vnd >= 0),
  coupon_code TEXT,
  discount_vnd INTEGER NOT NULL DEFAULT 0 CHECK (discount_vnd >= 0),
  amount_vnd INTEGER NOT NULL CHECK (amount_vnd >= 0),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'expired', 'cancelled', 'refunded')),
  expires_at INTEGER NOT NULL,
  paid_at INTEGER,
  delivered_credentials_enc TEXT,
  issue_status TEXT NOT NULL DEFAULT 'none' CHECK (issue_status IN ('none', 'reported', 'reviewing', 'resolved', 'rejected')),
  issue_note TEXT NOT NULL DEFAULT '',
  issue_reported_at INTEGER,
  admin_note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_orders_user_created ON orders(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_status_expires ON orders(status, expires_at);
CREATE INDEX IF NOT EXISTS idx_orders_account_id ON orders(account_id);
CREATE INDEX IF NOT EXISTS idx_orders_issue_status ON orders(issue_status);

CREATE TABLE IF NOT EXISTS payments (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL DEFAULT 'sepay',
  provider_tx_id TEXT NOT NULL UNIQUE,
  order_id TEXT REFERENCES orders(id),
  order_code TEXT NOT NULL DEFAULT '',
  transfer_amount INTEGER NOT NULL,
  transfer_type TEXT NOT NULL DEFAULT 'in',
  transfer_content TEXT NOT NULL DEFAULT '',
  bank_gateway TEXT NOT NULL DEFAULT '',
  account_number TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('matched', 'amount_mismatch', 'order_not_found', 'already_paid', 'ignored')),
  raw_payload TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_payments_order_id ON payments(order_id);
CREATE INDEX IF NOT EXISTS idx_payments_created_at ON payments(created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_matched_order
  ON payments(order_id)
  WHERE status = 'matched' AND order_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS rate_limits (
  bucket_key TEXT PRIMARY KEY,
  hits INTEGER NOT NULL DEFAULT 1,
  reset_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rate_limits_reset ON rate_limits(reset_at);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT '',
  updated_by TEXT REFERENCES users(id),
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL DEFAULT 'system',
  actor_role TEXT NOT NULL DEFAULT 'system',
  action TEXT NOT NULL,
  target_type TEXT NOT NULL DEFAULT '',
  target_id TEXT NOT NULL DEFAULT '',
  meta_json TEXT NOT NULL DEFAULT '{}',
  ip_hash TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_created_at ON audit_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_logs(action);

INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES
  ('shop_name', 'FF Zone Shop', 0),
  ('support_zalo', '', 0),
  ('support_facebook', '', 0),
  ('support_telegram', '', 0),
  ('announcement', 'Giao acc tự động 24/7 ngay sau khi chuyển khoản VietQR.', 0);
