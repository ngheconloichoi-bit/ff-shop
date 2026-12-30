// D1 database storage layer (0 dependencies, strict RBAC, external https image URL validation)

import {
  decryptCredentials,
  encryptCredentials,
  generateAccountCode,
  generateOrderCode,
  isSafeExternalImageUrl,
  isSafeHttpUrl,
  randomId,
  sha256Hex,
} from './security.js';

export const RESERVATION_TTL_MS = 10 * 60 * 1000; // 10 minutes
export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
export const ALLOWED_LOGIN_TYPES = ['Garena', 'Facebook', 'Google', 'VK'];
export const ALLOWED_ROLES = ['customer', 'ctv', 'admin'];

const PUBLIC_ACCOUNT_COLUMNS = `
  id, code, title, description, price_vnd, original_price_vnd,
  rank_name, level, skin_count, gun_skins, characters, login_type,
  images_json, status, reserved_until, sold_at, created_at, updated_at
`;

const SORT_MAP = {
  newest: 'created_at DESC',
  sold_desc: 'sold_at DESC, created_at DESC',
  price_asc: 'price_vnd ASC, created_at DESC',
  price_desc: 'price_vnd DESC, created_at DESC',
  level_desc: 'level DESC, price_vnd DESC',
  skin_desc: 'skin_count DESC, price_vnd DESC',
};

function parseJsonArray(raw) {
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function normalizeLoginType(input) {
  const s = String(input || '').trim().toLowerCase();
  if (s === 'garena') return 'Garena';
  if (s === 'fb' || s === 'facebook') return 'Facebook';
  if (s === 'gg' || s === 'google') return 'Google';
  if (s === 'vk') return 'VK';
  return null;
}

export function toPublicAccount(row, now = Date.now()) {
  if (!row) return null;
  const isExpiredReserve = row.status === 'reserved' && Number(row.reserved_until || 0) <= now;
  const effectiveStatus = isExpiredReserve ? 'available' : row.status;
  const images = parseJsonArray(row.images_json).filter((u) => isSafeExternalImageUrl(u));
  return {
    id: row.id,
    code: row.code,
    title: row.title,
    description: row.description,
    price_vnd: Number(row.price_vnd),
    original_price_vnd: row.original_price_vnd != null ? Number(row.original_price_vnd) : null,
    rank_name: row.rank_name,
    level: Number(row.level),
    skin_count: Number(row.skin_count),
    gun_skins: row.gun_skins,
    characters: row.characters,
    login_type: row.login_type,
    image_url: images[0] || '',
    images,
    status: effectiveStatus,
    reserved_until: effectiveStatus === 'reserved' ? Number(row.reserved_until) : 0,
    sold_at: row.sold_at ? Number(row.sold_at) : null,
    created_at: Number(row.created_at),
  };
}

export function validateAndNormalizeImages(images, imageUrl = '') {
  const candidates = [];
  if (typeof imageUrl === 'string' && imageUrl.trim()) {
    candidates.push(imageUrl.trim());
  }
  if (Array.isArray(images)) {
    for (const item of images) {
      if (typeof item === 'string' && item.trim()) candidates.push(item.trim());
    }
  } else if (typeof images === 'string' && images.trim()) {
    for (const part of images.split(/[\r\n;,]+/)) {
      if (part.trim()) candidates.push(part.trim());
    }
  }

  const out = [];
  const seen = new Set();
  for (const raw of candidates.slice(0, 10)) {
    if (!isSafeExternalImageUrl(raw)) {
      throw new Error('Invalid image_url: must be a public https:// URL');
    }
    if (!seen.has(raw)) {
      seen.add(raw);
      out.push(raw);
    }
  }
  if (out.length === 0) {
    throw new Error('At least 1 valid https:// image_url is required');
  }
  return out;
}

// --- Users & Sessions ---

export async function getUserByEmail(db, email) {
  return db.prepare('SELECT * FROM users WHERE email = ?').bind(email).first();
}

export async function getUserById(db, id) {
  return db
    .prepare('SELECT id, email, display_name, role, is_active, created_at, updated_at FROM users WHERE id = ?')
    .bind(id)
    .first();
}

export async function createUser(db, { email, passwordHash, displayName = '', role = 'customer', now = Date.now() }) {
  if (!ALLOWED_ROLES.includes(role)) {
    throw new Error('Invalid role');
  }
  const id = randomId();
  await db
    .prepare(
      `INSERT INTO users (id, email, password_hash, display_name, role, is_active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?)`
    )
    .bind(id, email, passwordHash, String(displayName).trim().slice(0, 80), role, now, now)
    .run();
  return { id, email, display_name: String(displayName).trim().slice(0, 80), role, is_active: 1, created_at: now };
}

export async function listUsersAdmin(db, { role, q, limit = 100 } = {}) {
  const where = [];
  const params = [];
  if (role && ALLOWED_ROLES.includes(role)) {
    where.push('role = ?');
    params.push(role);
  }
  if (q) {
    where.push('(email LIKE ? OR display_name LIKE ?)');
    const like = `%${q.trim()}%`;
    params.push(like, like);
  }
  const sql = `SELECT id, email, display_name, role, is_active, created_at, updated_at
    FROM users ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY created_at DESC LIMIT ?`;
  params.push(Math.min(200, Math.max(1, Number(limit) || 100)));
  const res = await db.prepare(sql).bind(...params).all();
  return res.results || [];
}

export async function updateUserRoleAdmin(db, { userId, role, isActive, now = Date.now() }) {
  if (role !== undefined && !ALLOWED_ROLES.includes(role)) {
    throw new Error('Invalid role');
  }
  const existing = await getUserById(db, userId);
  if (!existing) return null;
  const nextRole = role !== undefined ? role : existing.role;
  const nextActive = isActive !== undefined ? (isActive ? 1 : 0) : existing.is_active;
  await db
    .prepare('UPDATE users SET role = ?, is_active = ?, updated_at = ? WHERE id = ?')
    .bind(nextRole, nextActive, now, userId)
    .run();
  if (!nextActive) {
    await deleteUserSessions(db, userId);
  }
  return getUserById(db, userId);
}

export async function createSession(
  db,
  { userId, rawToken, csrfToken, ipHash = '', userAgent = '', ttlMs = SESSION_TTL_MS, now = Date.now() }
) {
  const tokenHash = await sha256Hex(rawToken);
  const expiresAt = now + ttlMs;
  await db
    .prepare(
      `INSERT INTO sessions (id, user_id, csrf_token, ip_hash, user_agent, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(tokenHash, userId, csrfToken, ipHash, String(userAgent).slice(0, 200), expiresAt, now)
    .run();
  return { id: tokenHash, user_id: userId, csrf_token: csrfToken, expires_at: expiresAt };
}

export async function getSessionWithUser(db, rawToken, now = Date.now()) {
  if (!rawToken || typeof rawToken !== 'string') return null;
  const tokenHash = await sha256Hex(rawToken);
  const row = await db
    .prepare(
      `SELECT s.id AS session_id, s.csrf_token, s.expires_at,
              u.id AS user_id, u.email, u.display_name, u.role, u.is_active
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.id = ? AND s.expires_at > ? AND u.is_active = 1`
    )
    .bind(tokenHash, now)
    .first();
  if (!row) return null;
  return {
    id: row.session_id,
    csrf_token: row.csrf_token,
    expires_at: Number(row.expires_at),
    user: {
      id: row.user_id,
      email: row.email,
      display_name: row.display_name,
      role: row.role,
    },
  };
}

export async function deleteSession(db, rawToken) {
  if (!rawToken) return;
  const tokenHash = await sha256Hex(rawToken);
  await db.prepare('DELETE FROM sessions WHERE id = ?').bind(tokenHash).run();
}

export async function deleteUserSessions(db, userId) {
  await db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(userId).run();
}

// --- Public Catalog & Account Management ---

export async function listPublicAccounts(
  db,
  {
    q = '',
    loginType = '',
    rank = '',
    minPrice = 0,
    maxPrice = 0,
    sort = 'newest',
    includeSold = false,
    page = 1,
    pageSize = 24,
    now = Date.now(),
  } = {}
) {
  const where = ["status != 'disabled'"];
  const params = [];

  if (!includeSold) {
    where.push("(status = 'available' OR status = 'reserved')");
  }
  if (q && q.trim()) {
    const like = `%${q.trim()}%`;
    where.push('(code LIKE ? OR title LIKE ? OR gun_skins LIKE ? OR characters LIKE ? OR description LIKE ?)');
    params.push(like, like, like, like, like);
  }
  if (loginType) {
    const normalized = normalizeLoginType(loginType);
    if (normalized) {
      where.push('login_type = ?');
      params.push(normalized);
    }
  }
  if (rank && rank.trim()) {
    where.push('rank_name LIKE ?');
    params.push(`%${rank.trim()}%`);
  }
  const minP = Number(minPrice) || 0;
  if (minP > 0) {
    where.push('price_vnd >= ?');
    params.push(minP);
  }
  const maxP = Number(maxPrice) || 0;
  if (maxP > 0) {
    where.push('price_vnd <= ?');
    params.push(maxP);
  }

  const orderBy = SORT_MAP[sort] || SORT_MAP.newest;
  const limit = Math.min(60, Math.max(1, Number(pageSize) || 24));
  const currentPage = Math.max(1, Number(page) || 1);
  const offset = (currentPage - 1) * limit;
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const countRow = await db
    .prepare(`SELECT COUNT(*) AS total FROM accounts_stock ${whereSql}`)
    .bind(...params)
    .first();

  const rows = await db
    .prepare(`SELECT ${PUBLIC_ACCOUNT_COLUMNS} FROM accounts_stock ${whereSql} ORDER BY ${orderBy} LIMIT ? OFFSET ?`)
    .bind(...params, limit, offset)
    .all();

  return {
    items: (rows.results || []).map((r) => toPublicAccount(r, now)),
    total: Number(countRow?.total || 0),
    page: currentPage,
    pageSize: limit,
  };
}

export async function getPublicAccountByIdOrCode(db, idOrCode, now = Date.now()) {
  const row = await db
    .prepare(
      `SELECT ${PUBLIC_ACCOUNT_COLUMNS}
       FROM accounts_stock
       WHERE (id = ? OR code = ?) AND status != 'disabled'`
    )
    .bind(idOrCode, idOrCode)
    .first();
  return toPublicAccount(row, now);
}

export async function listManageAccounts(
  db,
  { actor, status = '', q = '', page = 1, pageSize = 50, now = Date.now() }
) {
  const where = [];
  const params = [];

  if (actor.role === 'ctv') {
    where.push('created_by = ?');
    params.push(actor.id);
  } else if (actor.role !== 'admin') {
    throw new Error('Forbidden');
  }

  if (status && ['available', 'reserved', 'sold', 'disabled'].includes(status)) {
    where.push('status = ?');
    params.push(status);
  }
  if (q && q.trim()) {
    const like = `%${q.trim()}%`;
    where.push('(code LIKE ? OR title LIKE ? OR gun_skins LIKE ?)');
    params.push(like, like, like);
  }

  const limit = Math.min(100, Math.max(1, Number(pageSize) || 50));
  const currentPage = Math.max(1, Number(page) || 1);
  const offset = (currentPage - 1) * limit;
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const countRow = await db
    .prepare(`SELECT COUNT(*) AS total FROM accounts_stock ${whereSql}`)
    .bind(...params)
    .first();

  const rows = await db
    .prepare(
      `SELECT ${PUBLIC_ACCOUNT_COLUMNS}, created_by
       FROM accounts_stock ${whereSql}
       ORDER BY created_at DESC LIMIT ? OFFSET ?`
    )
    .bind(...params, limit, offset)
    .all();

  return {
    items: (rows.results || []).map((r) => ({
      ...toPublicAccount(r, now),
      created_by: r.created_by,
    })),
    total: Number(countRow?.total || 0),
    page: currentPage,
    pageSize: limit,
  };
}

export async function getAccountForManagement(db, { id, actor, masterSecret, now = Date.now() }) {
  if (actor.role !== 'admin' && actor.role !== 'ctv') {
    return { ok: false, status: 403, error: 'Forbidden' };
  }
  const row = await db.prepare('SELECT * FROM accounts_stock WHERE id = ?').bind(id).first();
  if (!row) return { ok: false, status: 404, error: 'Account not found' };

  if (actor.role === 'ctv' && row.created_by !== actor.id) {
    return { ok: false, status: 403, error: 'CTV can only view own accounts' };
  }

  const pub = toPublicAccount(row, now);
  // CTV must NEVER see credentials of sold or reserved accounts
  const canDecrypt = actor.role === 'admin' || (actor.role === 'ctv' && pub.status === 'available');
  const credentials = canDecrypt ? await decryptCredentials(row.credentials_enc, masterSecret) : null;

  return {
    ok: true,
    account: {
      ...pub,
      created_by: row.created_by,
      credentials,
    },
  };
}

function validateAccountInput(data, credentials, { requireCredentials = true } = {}) {
  const title = String(data.title || '').trim();
  if (title.length < 3 || title.length > 160) {
    throw new Error('Title must be 3-160 characters');
  }
  const priceVnd = Math.floor(Number(data.price_vnd));
  if (!Number.isFinite(priceVnd) || priceVnd < 1000 || priceVnd > 500_000_000) {
    throw new Error('Price must be between 1,000 and 500,000,000 VND');
  }
  let originalPriceVnd = null;
  if (data.original_price_vnd !== undefined && data.original_price_vnd !== null && data.original_price_vnd !== '') {
    const orig = Math.floor(Number(data.original_price_vnd));
    if (!Number.isFinite(orig) || orig < priceVnd) {
      throw new Error('Original price must be >= price_vnd');
    }
    originalPriceVnd = orig;
  }
  const loginType = normalizeLoginType(data.login_type || credentials?.login_type);
  if (!loginType) {
    throw new Error('login_type must be Garena, Facebook, Google, or VK');
  }
  const level = Math.max(1, Math.min(100, Math.floor(Number(data.level) || 1)));
  const skinCount = Math.max(0, Math.min(10000, Math.floor(Number(data.skin_count) || 0)));

  let cleanCreds = null;
  if (credentials) {
    const username = String(credentials.username || '').trim();
    const password = String(credentials.password || '').trim();
    const recovery = String(credentials.recovery || '').trim();
    if (!username || !password) {
      throw new Error('Credentials require username and password');
    }
    cleanCreds = { username, password, recovery, login_type: loginType };
  } else if (requireCredentials) {
    throw new Error('Credentials are required');
  }

  return {
    code: data.code ? String(data.code).trim().toUpperCase().slice(0, 32) : generateAccountCode(),
    title,
    description: String(data.description || '').trim().slice(0, 2000),
    price_vnd: priceVnd,
    original_price_vnd: originalPriceVnd,
    rank_name: String(data.rank_name || '').trim().slice(0, 50),
    level,
    skin_count: skinCount,
    gun_skins: String(data.gun_skins || '').trim().slice(0, 500),
    characters: String(data.characters || '').trim().slice(0, 300),
    login_type: loginType,
    images: validateAndNormalizeImages(data.images, data.image_url),
    credentials: cleanCreds,
  };
}

export async function createAccount(db, { data, credentials, masterSecret, actorId, now = Date.now() }) {
  const clean = validateAccountInput(data, credentials, { requireCredentials: true });
  const credEnc = await encryptCredentials(clean.credentials, masterSecret);
  const id = randomId();

  await db
    .prepare(
      `INSERT INTO accounts_stock (
         id, code, title, description, price_vnd, original_price_vnd,
         rank_name, level, skin_count, gun_skins, characters, login_type,
         images_json, credentials_enc, status, reserved_until, created_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'available', 0, ?, ?, ?)`
    )
    .bind(
      id,
      clean.code,
      clean.title,
      clean.description,
      clean.price_vnd,
      clean.original_price_vnd,
      clean.rank_name,
      clean.level,
      clean.skin_count,
      clean.gun_skins,
      clean.characters,
      clean.login_type,
      JSON.stringify(clean.images),
      credEnc,
      actorId,
      now,
      now
    )
    .run();

  const row = await db.prepare(`SELECT ${PUBLIC_ACCOUNT_COLUMNS} FROM accounts_stock WHERE id = ?`).bind(id).first();
  return toPublicAccount(row, now);
}

export async function updateAccount(db, { id, patch, credentials, masterSecret, actor, now = Date.now() }) {
  if (actor.role !== 'admin' && actor.role !== 'ctv') {
    return { ok: false, status: 403, error: 'Forbidden' };
  }
  const existing = await db.prepare('SELECT * FROM accounts_stock WHERE id = ?').bind(id).first();
  if (!existing) return { ok: false, status: 404, error: 'Account not found' };

  const currentPub = toPublicAccount(existing, now);
  if (actor.role === 'ctv') {
    if (existing.created_by !== actor.id) {
      return { ok: false, status: 403, error: 'CTV can only edit own accounts' };
    }
    if (currentPub.status !== 'available') {
      return { ok: false, status: 409, error: 'Cannot edit reserved or sold account' };
    }
  } else if (existing.status === 'sold' && credentials) {
    return { ok: false, status: 409, error: 'Cannot overwrite credentials of a sold account' };
  }

  const merged = {
    code: existing.code,
    title: patch.title !== undefined ? patch.title : existing.title,
    description: patch.description !== undefined ? patch.description : existing.description,
    price_vnd: patch.price_vnd !== undefined ? patch.price_vnd : existing.price_vnd,
    original_price_vnd:
      patch.original_price_vnd !== undefined ? patch.original_price_vnd : existing.original_price_vnd,
    rank_name: patch.rank_name !== undefined ? patch.rank_name : existing.rank_name,
    level: patch.level !== undefined ? patch.level : existing.level,
    skin_count: patch.skin_count !== undefined ? patch.skin_count : existing.skin_count,
    gun_skins: patch.gun_skins !== undefined ? patch.gun_skins : existing.gun_skins,
    characters: patch.characters !== undefined ? patch.characters : existing.characters,
    login_type: patch.login_type !== undefined ? patch.login_type : existing.login_type,
    image_url: patch.image_url !== undefined ? patch.image_url : '',
    images:
      patch.images !== undefined
        ? patch.images
        : patch.image_url !== undefined
          ? []
          : parseJsonArray(existing.images_json),
  };

  const clean = validateAccountInput(merged, credentials || null, { requireCredentials: false });
  const nextCredEnc = clean.credentials
    ? await encryptCredentials(clean.credentials, masterSecret)
    : existing.credentials_enc;

  let nextStatus = existing.status;
  if (patch.status && (patch.status === 'available' || patch.status === 'disabled')) {
    if (existing.status !== 'sold' && !(existing.status === 'reserved' && existing.reserved_until > now)) {
      nextStatus = patch.status;
    }
  }

  await db
    .prepare(
      `UPDATE accounts_stock
       SET title = ?, description = ?, price_vnd = ?, original_price_vnd = ?,
           rank_name = ?, level = ?, skin_count = ?, gun_skins = ?, characters = ?,
           login_type = ?, images_json = ?, credentials_enc = ?, status = ?, updated_at = ?
       WHERE id = ?`
    )
    .bind(
      clean.title,
      clean.description,
      clean.price_vnd,
      clean.original_price_vnd,
      clean.rank_name,
      clean.level,
      clean.skin_count,
      clean.gun_skins,
      clean.characters,
      clean.login_type,
      JSON.stringify(clean.images),
      nextCredEnc,
      nextStatus,
      now,
      id
    )
    .run();

  const updated = await db
    .prepare(`SELECT ${PUBLIC_ACCOUNT_COLUMNS} FROM accounts_stock WHERE id = ?`)
    .bind(id)
    .first();
  return { ok: true, account: toPublicAccount(updated, now) };
}

export async function bulkImportAccounts(db, { rows, masterSecret, actorId, now = Date.now() }) {
  const inserted = [];
  const errors = [];
  for (let i = 0; i < rows.length; i++) {
    const entry = rows[i];
    const line = entry.line ?? i + 1;
    try {
      const account = await createAccount(db, {
        data: entry.data,
        credentials: entry.credentials,
        masterSecret,
        actorId,
        now: now + i,
      });
      inserted.push(account);
    } catch (err) {
      errors.push({ line, reason: err?.message || 'Invalid row' });
    }
  }
  return { insertedCount: inserted.length, inserted, errors };
}

// --- Coupons ---

export async function getCouponByCode(db, code) {
  const clean = String(code || '').trim().toUpperCase();
  if (!clean) return null;
  return db.prepare('SELECT * FROM coupons WHERE code = ?').bind(clean).first();
}

export function evaluateCoupon(coupon, subtotalVnd, now = Date.now()) {
  if (!coupon || !coupon.is_active) {
    return { valid: false, discountVnd: 0, reason: 'coupon_invalid' };
  }
  if (coupon.starts_at > 0 && now < coupon.starts_at) {
    return { valid: false, discountVnd: 0, reason: 'coupon_not_started' };
  }
  if (coupon.expires_at > 0 && now > coupon.expires_at) {
    return { valid: false, discountVnd: 0, reason: 'coupon_expired' };
  }
  if (coupon.usage_limit > 0 && coupon.used_count >= coupon.usage_limit) {
    return { valid: false, discountVnd: 0, reason: 'coupon_exhausted' };
  }
  if (subtotalVnd < coupon.min_order_vnd) {
    return { valid: false, discountVnd: 0, reason: 'coupon_min_order_not_met' };
  }

  let discount = 0;
  if (coupon.discount_type === 'percent') {
    discount = Math.floor((subtotalVnd * coupon.discount_value) / 100);
    if (coupon.max_discount_vnd > 0) {
      discount = Math.min(discount, coupon.max_discount_vnd);
    }
  } else {
    discount = coupon.discount_value;
  }
  discount = Math.max(0, Math.min(discount, subtotalVnd));
  return { valid: true, discountVnd: discount, reason: null };
}

export async function listCoupons(db) {
  const res = await db.prepare('SELECT * FROM coupons ORDER BY created_at DESC').all();
  return res.results || [];
}

export async function createCoupon(db, { data, actorId, now = Date.now() }) {
  const code = String(data.code || '').trim().toUpperCase();
  if (!/^[A-Z0-9_-]{3,32}$/.test(code)) {
    throw new Error('Coupon code must be 3-32 uppercase alphanumeric characters');
  }
  const discountType = data.discount_type === 'percent' ? 'percent' : data.discount_type === 'fixed' ? 'fixed' : null;
  if (!discountType) throw new Error('discount_type must be percent or fixed');
  const discountValue = Math.floor(Number(data.discount_value));
  if (!Number.isFinite(discountValue) || discountValue <= 0) {
    throw new Error('discount_value must be > 0');
  }
  if (discountType === 'percent' && discountValue > 90) {
    throw new Error('Percent discount cannot exceed 90%');
  }
  const minOrderVnd = Math.max(0, Math.floor(Number(data.min_order_vnd) || 0));
  const maxDiscountVnd = Math.max(0, Math.floor(Number(data.max_discount_vnd) || 0));
  const usageLimit = Math.max(0, Math.floor(Number(data.usage_limit) || 0));
  const startsAt = Math.max(0, Math.floor(Number(data.starts_at) || 0));
  const expiresAt = Math.max(0, Math.floor(Number(data.expires_at) || 0));
  const id = randomId();

  await db
    .prepare(
      `INSERT INTO coupons (
         id, code, discount_type, discount_value, min_order_vnd, max_discount_vnd,
         usage_limit, used_count, starts_at, expires_at, is_active, created_by, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 1, ?, ?)`
    )
    .bind(id, code, discountType, discountValue, minOrderVnd, maxDiscountVnd, usageLimit, startsAt, expiresAt, actorId, now)
    .run();

  return db.prepare('SELECT * FROM coupons WHERE id = ?').bind(id).first();
}

export async function toggleCoupon(db, { id, isActive }) {
  await db.prepare('UPDATE coupons SET is_active = ? WHERE id = ?').bind(isActive ? 1 : 0, id).run();
  return db.prepare('SELECT * FROM coupons WHERE id = ?').bind(id).first();
}

// --- Atomic Reservation, Orders & Expiration ---

export async function getPublicStockSummary(db, now = Date.now()) {
  const row = await db
    .prepare(
      `SELECT
         SUM(CASE WHEN status = 'available' OR (status = 'reserved' AND reserved_until <= ?) THEN 1 ELSE 0 END) AS available_count,
         SUM(CASE WHEN status = 'reserved' AND reserved_until > ? THEN 1 ELSE 0 END) AS reserved_count,
         SUM(CASE WHEN status = 'sold' THEN 1 ELSE 0 END) AS sold_count
       FROM accounts_stock
       WHERE status != 'disabled'`
    )
    .bind(now, now)
    .first();
  return {
    available_count: Number(row?.available_count || 0),
    reserved_count: Number(row?.reserved_count || 0),
    sold_count: Number(row?.sold_count || 0),
  };
}

export async function releaseExpiredOrders(db, now = Date.now()) {
  const expiredRes = await db
    .prepare("SELECT id, account_id, coupon_code FROM orders WHERE status = 'pending' AND expires_at <= ? LIMIT 50")
    .bind(now)
    .all();

  const expiredOrders = expiredRes.results || [];
  let released = 0;

  for (const ord of expiredOrders) {
    const stmts = [
      db
        .prepare("UPDATE orders SET status = 'expired', updated_at = ? WHERE id = ? AND status = 'pending'")
        .bind(now, ord.id),
      db
        .prepare(
          `UPDATE accounts_stock
           SET status = 'available', reserved_by_order_id = NULL, reserved_until = 0, updated_at = ?
           WHERE id = ? AND status = 'reserved' AND reserved_by_order_id = ?
             AND EXISTS (SELECT 1 FROM orders WHERE id = ? AND status = 'expired' AND updated_at = ?)`
        )
        .bind(now, ord.account_id, ord.id, ord.id, now),
    ];
    if (ord.coupon_code) {
      stmts.push(
        db
          .prepare(
            `UPDATE coupons
             SET used_count = MAX(0, used_count - 1)
             WHERE code = ?
               AND EXISTS (SELECT 1 FROM orders WHERE id = ? AND status = 'expired' AND updated_at = ?)`
          )
          .bind(ord.coupon_code, ord.id, now)
      );
    }
    const res = await db.batch(stmts);
    if ((res[0]?.meta?.changes || 0) === 1) {
      released++;
    }
  }
  return released;
}

export async function createOrderAtomic(db, { userId, accountId, couponCode = '', now = Date.now() }) {
  await releaseExpiredOrders(db, now);

  const account = await db
    .prepare(
      `SELECT id, code, title, price_vnd, status, reserved_until
       FROM accounts_stock WHERE id = ?`
    )
    .bind(accountId)
    .first();

  if (!account || account.status === 'disabled' || account.status === 'sold') {
    return { ok: false, status: 409, error: 'account_unavailable' };
  }

  const subtotalVnd = Number(account.price_vnd);
  let appliedCoupon = null;
  let discountVnd = 0;

  if (couponCode && couponCode.trim()) {
    const coupon = await getCouponByCode(db, couponCode);
    const check = evaluateCoupon(coupon, subtotalVnd, now);
    if (!check.valid) {
      return { ok: false, status: 400, error: check.reason };
    }
    const claim = await db
      .prepare(
        `UPDATE coupons
         SET used_count = used_count + 1
         WHERE id = ?
           AND is_active = 1
           AND (starts_at = 0 OR starts_at <= ?)
           AND (expires_at = 0 OR expires_at >= ?)
           AND (usage_limit = 0 OR used_count < usage_limit)`
      )
      .bind(coupon.id, now, now)
      .run();
    if ((claim.meta?.changes || 0) !== 1) {
      return { ok: false, status: 400, error: 'coupon_unavailable' };
    }
    appliedCoupon = coupon.code;
    discountVnd = check.discountVnd;
  }

  const amountVnd = Math.max(1000, subtotalVnd - discountVnd);
  const orderId = randomId();
  const orderCode = generateOrderCode('FF', 8);
  const expiresAt = now + RESERVATION_TTL_MS;

  // Atomic lock: only succeeds if available OR previous reservation has expired
  const lockRes = await db
    .prepare(
      `UPDATE accounts_stock
       SET status = 'reserved',
           reserved_by_order_id = ?,
           reserved_until = ?,
           updated_at = ?
       WHERE id = ?
         AND (
           status = 'available'
           OR (status = 'reserved' AND reserved_until <= ?)
         )`
    )
    .bind(orderId, expiresAt, now, accountId, now)
    .run();

  if ((lockRes.meta?.changes || 0) !== 1) {
    if (appliedCoupon) {
      await db
        .prepare('UPDATE coupons SET used_count = MAX(0, used_count - 1) WHERE code = ?')
        .bind(appliedCoupon)
        .run();
    }
    return { ok: false, status: 409, error: 'account_already_reserved' };
  }

  try {
    await db
      .prepare(
        `INSERT INTO orders (
           id, order_code, user_id, account_id, account_code, account_title,
           subtotal_vnd, coupon_code, discount_vnd, amount_vnd, status,
           expires_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`
      )
      .bind(
        orderId,
        orderCode,
        userId,
        account.id,
        account.code,
        account.title,
        subtotalVnd,
        appliedCoupon,
        discountVnd,
        amountVnd,
        expiresAt,
        now,
        now
      )
      .run();
  } catch (err) {
    // Roll back reservation & coupon slot if insert failed
    await db
      .prepare(
        `UPDATE accounts_stock
         SET status = 'available', reserved_by_order_id = NULL, reserved_until = 0, updated_at = ?
         WHERE id = ? AND reserved_by_order_id = ?`
      )
      .bind(now, accountId, orderId)
      .run();
    if (appliedCoupon) {
      await db
        .prepare('UPDATE coupons SET used_count = MAX(0, used_count - 1) WHERE code = ?')
        .bind(appliedCoupon)
        .run();
    }
    throw err;
  }

  const order = await db
    .prepare(
      `SELECT id, order_code, user_id, account_id, account_code, account_title,
              subtotal_vnd, coupon_code, discount_vnd, amount_vnd, status,
              expires_at, paid_at, issue_status, issue_note, created_at
       FROM orders WHERE id = ?`
    )
    .bind(orderId)
    .first();

  return { ok: true, order };
}

export async function cancelPendingOrder(db, { orderId, userId, now = Date.now() }) {
  const order = await db.prepare('SELECT * FROM orders WHERE id = ?').bind(orderId).first();
  if (!order) return { ok: false, status: 404, error: 'order_not_found' };
  if (order.user_id !== userId) return { ok: false, status: 403, error: 'forbidden' };
  if (order.status !== 'pending') return { ok: false, status: 409, error: 'order_not_pending' };

  const stmts = [
    db
      .prepare("UPDATE orders SET status = 'cancelled', updated_at = ? WHERE id = ? AND status = 'pending'")
      .bind(now, orderId),
    db
      .prepare(
        `UPDATE accounts_stock
         SET status = 'available', reserved_by_order_id = NULL, reserved_until = 0, updated_at = ?
         WHERE id = ? AND status = 'reserved' AND reserved_by_order_id = ?
           AND EXISTS (SELECT 1 FROM orders WHERE id = ? AND status = 'cancelled' AND updated_at = ?)`
      )
      .bind(now, order.account_id, orderId, orderId, now),
  ];
  if (order.coupon_code) {
    stmts.push(
      db
        .prepare(
          `UPDATE coupons
           SET used_count = MAX(0, used_count - 1)
           WHERE code = ?
             AND EXISTS (SELECT 1 FROM orders WHERE id = ? AND status = 'cancelled' AND updated_at = ?)`
        )
        .bind(order.coupon_code, orderId, now)
    );
  }
  const res = await db.batch(stmts);
  if ((res[0]?.meta?.changes || 0) !== 1) {
    return { ok: false, status: 409, error: 'order_not_pending' };
  }
  return { ok: true };
}

// --- SePay Webhook Processing (Idempotent, Exact Amount Match, Auto Delivery) ---

export function extractOrderCode(content) {
  const upper = String(content || '').toUpperCase();
  const bounded = upper.match(/(?:^|[^A-Z0-9])(FF[A-Z0-9]{6,12})(?:$|[^A-Z0-9])/);
  if (bounded) return bounded[1];
  const fallback = upper.match(/(FF[A-HJ-NP-Z2-9]{8})/);
  return fallback ? fallback[1] : '';
}

async function recordPaymentRow(db, row) {
  try {
    await db
      .prepare(
        `INSERT INTO payments (
           id, provider, provider_tx_id, order_id, order_code,
           transfer_amount, transfer_type, transfer_content, bank_gateway,
           account_number, status, raw_payload, created_at
         ) VALUES (?, 'sepay', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        row.id,
        row.provider_tx_id,
        row.order_id,
        row.order_code,
        row.transfer_amount,
        row.transfer_type,
        row.transfer_content,
        row.bank_gateway,
        row.account_number,
        row.status,
        row.raw_payload,
        row.created_at
      )
      .run();
    return { inserted: true };
  } catch (err) {
    if (String(err?.message || '').toLowerCase().includes('unique')) {
      return { inserted: false, duplicate: true };
    }
    throw err;
  }
}

export async function processSepayPayment(
  db,
  {
    providerTxId,
    transferAmount,
    transferType = 'in',
    transferContent = '',
    bankGateway = '',
    accountNumber = '',
    rawPayload = '{}',
    now = Date.now(),
  }
) {
  const txId = String(providerTxId || '').trim();
  if (!txId) {
    return { ok: false, status: 400, error: 'missing_provider_tx_id' };
  }

  // Fast idempotency check
  const existingTx = await db
    .prepare('SELECT id, order_id, status FROM payments WHERE provider_tx_id = ?')
    .bind(txId)
    .first();
  if (existingTx) {
    return { ok: true, duplicate: true, matched: false, paymentStatus: existingTx.status, orderId: existingTx.order_id };
  }

  const amount = Math.floor(Number(transferAmount));
  const paymentId = randomId();
  const baseRow = {
    id: paymentId,
    provider_tx_id: txId,
    order_id: null,
    order_code: extractOrderCode(transferContent),
    transfer_amount: Number.isFinite(amount) ? amount : 0,
    transfer_type: String(transferType || 'in').toLowerCase(),
    transfer_content: String(transferContent || '').slice(0, 500),
    bank_gateway: String(bankGateway || '').slice(0, 60),
    account_number: String(accountNumber || '').slice(0, 40),
    raw_payload: typeof rawPayload === 'string' ? rawPayload.slice(0, 4000) : JSON.stringify(rawPayload).slice(0, 4000),
    created_at: now,
  };

  if (baseRow.transfer_type !== 'in' || !Number.isFinite(amount) || amount <= 0) {
    const ins = await recordPaymentRow(db, { ...baseRow, status: 'ignored' });
    return { ok: true, duplicate: !!ins.duplicate, matched: false, paymentStatus: 'ignored' };
  }

  if (!baseRow.order_code) {
    const ins = await recordPaymentRow(db, { ...baseRow, status: 'order_not_found' });
    return { ok: true, duplicate: !!ins.duplicate, matched: false, paymentStatus: 'order_not_found' };
  }

  const order = await db.prepare('SELECT * FROM orders WHERE order_code = ?').bind(baseRow.order_code).first();
  if (!order) {
    const ins = await recordPaymentRow(db, { ...baseRow, status: 'order_not_found' });
    return { ok: true, duplicate: !!ins.duplicate, matched: false, paymentStatus: 'order_not_found' };
  }

  baseRow.order_id = order.id;

  if (order.status === 'paid') {
    const ins = await recordPaymentRow(db, { ...baseRow, status: 'already_paid' });
    return { ok: true, duplicate: !!ins.duplicate, matched: false, paymentStatus: 'already_paid', orderId: order.id };
  }

  if (order.status !== 'pending') {
    const ins = await recordPaymentRow(db, { ...baseRow, status: 'ignored' });
    return { ok: true, duplicate: !!ins.duplicate, matched: false, paymentStatus: 'ignored', orderId: order.id };
  }

  // Exact amount verification prevents tampered payment values
  if (amount !== Number(order.amount_vnd)) {
    const ins = await recordPaymentRow(db, { ...baseRow, status: 'amount_mismatch' });
    return {
      ok: true,
      duplicate: !!ins.duplicate,
      matched: false,
      paymentStatus: 'amount_mismatch',
      orderId: order.id,
      expectedAmount: Number(order.amount_vnd),
      receivedAmount: amount,
    };
  }

  // Single atomic D1 batch: claim pending order + mark reserved stock sold + record matched payment.
  // Eliminates race window between webhook delivery, concurrent cancel/expiry, and duplicate transactions.
  try {
    const batchRes = await db.batch([
      db
        .prepare(
          `UPDATE orders
           SET status = 'paid',
               paid_at = ?,
               delivered_credentials_enc = (
                 SELECT credentials_enc FROM accounts_stock
                 WHERE id = orders.account_id AND status = 'reserved' AND reserved_by_order_id = orders.id
               ),
               updated_at = ?
           WHERE id = ?
             AND status = 'pending'
             AND EXISTS (
               SELECT 1 FROM accounts_stock
               WHERE id = orders.account_id AND status = 'reserved' AND reserved_by_order_id = orders.id
             )`
        )
        .bind(now, now, order.id),
      db
        .prepare(
          `UPDATE accounts_stock
           SET status = 'sold', sold_at = ?, reserved_until = 0, updated_at = ?
           WHERE id = ? AND status = 'reserved' AND reserved_by_order_id = ?
             AND EXISTS (SELECT 1 FROM orders WHERE id = ? AND status = 'paid' AND paid_at = ?)`
        )
        .bind(now, now, order.account_id, order.id, order.id, now),
      db
        .prepare(
          `INSERT INTO payments (
             id, provider, provider_tx_id, order_id, order_code,
             transfer_amount, transfer_type, transfer_content, bank_gateway,
             account_number, status, raw_payload, created_at
           )
           SELECT ?, 'sepay', ?, ?, ?, ?, ?, ?, ?, ?, 'matched', ?, ?
           WHERE EXISTS (SELECT 1 FROM orders WHERE id = ? AND status = 'paid' AND paid_at = ?)`
        )
        .bind(
          baseRow.id,
          baseRow.provider_tx_id,
          order.id,
          baseRow.order_code,
          baseRow.transfer_amount,
          baseRow.transfer_type,
          baseRow.transfer_content,
          baseRow.bank_gateway,
          baseRow.account_number,
          baseRow.raw_payload,
          now,
          order.id,
          now
        ),
    ]);

    if ((batchRes[0]?.meta?.changes || 0) !== 1) {
      const latest = await db.prepare('SELECT status FROM orders WHERE id = ?').bind(order.id).first();
      const fallbackStatus = latest?.status === 'paid' ? 'already_paid' : 'ignored';
      const ins = await recordPaymentRow(db, { ...baseRow, status: fallbackStatus });
      return {
        ok: true,
        duplicate: !!ins.duplicate,
        matched: false,
        paymentStatus: fallbackStatus,
        orderId: order.id,
      };
    }
  } catch (err) {
    if (String(err?.message || '').toLowerCase().includes('unique')) {
      const existing = await db
        .prepare('SELECT id, order_id, status FROM payments WHERE provider_tx_id = ?')
        .bind(txId)
        .first();
      if (existing) {
        return { ok: true, duplicate: true, matched: false, paymentStatus: existing.status, orderId: existing.order_id };
      }
      const ins = await recordPaymentRow(db, { ...baseRow, status: 'already_paid' });
      return { ok: true, duplicate: !!ins.duplicate, matched: false, paymentStatus: 'already_paid', orderId: order.id };
    }
    throw err;
  }

  return {
    ok: true,
    duplicate: false,
    matched: true,
    paymentStatus: 'matched',
    paymentId,
    order: {
      id: order.id,
      order_code: order.order_code,
      user_id: order.user_id,
      account_code: order.account_code,
      account_title: order.account_title,
      amount_vnd: Number(order.amount_vnd),
      paid_at: now,
    },
  };
}

// --- Order Queries (Strict IDOR + No Pre-Payment Credential Leak) ---

export async function listUserOrders(db, { userId, page = 1, pageSize = 20, now = Date.now() }) {
  await releaseExpiredOrders(db, now);
  const limit = Math.min(50, Math.max(1, Number(pageSize) || 20));
  const currentPage = Math.max(1, Number(page) || 1);
  const offset = (currentPage - 1) * limit;

  const rows = await db
    .prepare(
      `SELECT id, order_code, account_id, account_code, account_title,
              subtotal_vnd, coupon_code, discount_vnd, amount_vnd, status,
              expires_at, paid_at, issue_status, issue_note, issue_reported_at, created_at
       FROM orders
       WHERE user_id = ?
       ORDER BY created_at DESC LIMIT ? OFFSET ?`
    )
    .bind(userId, limit, offset)
    .all();

  return (rows.results || []).map((o) => ({
    ...o,
    subtotal_vnd: Number(o.subtotal_vnd),
    discount_vnd: Number(o.discount_vnd),
    amount_vnd: Number(o.amount_vnd),
    expires_at: Number(o.expires_at),
    paid_at: o.paid_at ? Number(o.paid_at) : null,
    created_at: Number(o.created_at),
  }));
}

export async function getOrderDetail(db, { orderId, actor, masterSecret, now = Date.now() }) {
  await releaseExpiredOrders(db, now);
  const order = await db
    .prepare(
      `SELECT o.*, u.email AS buyer_email
       FROM orders o
       JOIN users u ON u.id = o.user_id
       WHERE o.id = ? OR o.order_code = ?`
    )
    .bind(orderId, orderId)
    .first();

  if (!order) return { ok: false, status: 404, error: 'order_not_found' };

  // Strict IDOR & RBAC check: only buyer or admin (NEVER CTV or another buyer)
  const isOwner = order.user_id === actor.id;
  const isAdmin = actor.role === 'admin';
  if (!isOwner && !isAdmin) {
    return { ok: false, status: 403, error: 'forbidden' };
  }

  let credentials = null;
  if (order.status === 'paid' && order.delivered_credentials_enc) {
    credentials = await decryptCredentials(order.delivered_credentials_enc, masterSecret);
  }

  return {
    ok: true,
    order: {
      id: order.id,
      order_code: order.order_code,
      user_id: order.user_id,
      buyer_email: isAdmin ? order.buyer_email : undefined,
      account_id: order.account_id,
      account_code: order.account_code,
      account_title: order.account_title,
      subtotal_vnd: Number(order.subtotal_vnd),
      coupon_code: order.coupon_code,
      discount_vnd: Number(order.discount_vnd),
      amount_vnd: Number(order.amount_vnd),
      status: order.status,
      expires_at: Number(order.expires_at),
      paid_at: order.paid_at ? Number(order.paid_at) : null,
      issue_status: order.issue_status,
      issue_note: order.issue_note,
      issue_reported_at: order.issue_reported_at ? Number(order.issue_reported_at) : null,
      admin_note: isAdmin ? order.admin_note : undefined,
      created_at: Number(order.created_at),
      credentials,
    },
  };
}

export async function reportOrderIssue(db, { orderId, userId, note, now = Date.now() }) {
  const cleanNote = String(note || '').trim().slice(0, 1000);
  if (cleanNote.length < 5) {
    return { ok: false, status: 400, error: 'issue_note_too_short' };
  }
  const order = await db
    .prepare('SELECT id, order_code, user_id, account_code, amount_vnd, status, issue_status FROM orders WHERE id = ?')
    .bind(orderId)
    .first();

  if (!order) return { ok: false, status: 404, error: 'order_not_found' };
  if (order.user_id !== userId) return { ok: false, status: 403, error: 'forbidden' };
  if (order.status !== 'paid') return { ok: false, status: 409, error: 'order_not_paid' };
  if (order.issue_status !== 'none') return { ok: false, status: 409, error: 'issue_already_reported' };

  const upd = await db
    .prepare(
      `UPDATE orders
       SET issue_status = 'reported', issue_note = ?, issue_reported_at = ?, updated_at = ?
       WHERE id = ? AND user_id = ? AND status = 'paid' AND issue_status = 'none'`
    )
    .bind(cleanNote, now, now, order.id, userId)
    .run();

  if ((upd.meta?.changes || 0) !== 1) {
    return { ok: false, status: 409, error: 'issue_already_reported' };
  }

  return { ok: true, order: { ...order, issue_status: 'reported', issue_note: cleanNote, issue_reported_at: now } };
}

// --- Admin Orders, Payments & Revenue (Admin role ONLY) ---

export async function listAdminOrders(db, { status = '', issueStatus = '', q = '', page = 1, pageSize = 50, now = Date.now() }) {
  await releaseExpiredOrders(db, now);
  const where = [];
  const params = [];
  if (status && ['pending', 'paid', 'expired', 'cancelled', 'refunded'].includes(status)) {
    where.push('o.status = ?');
    params.push(status);
  }
  if (issueStatus && ['none', 'reported', 'reviewing', 'resolved', 'rejected'].includes(issueStatus)) {
    where.push('o.issue_status = ?');
    params.push(issueStatus);
  }
  if (q && q.trim()) {
    const like = `%${q.trim()}%`;
    where.push('(o.order_code LIKE ? OR o.account_code LIKE ? OR u.email LIKE ?)');
    params.push(like, like, like);
  }
  const limit = Math.min(100, Math.max(1, Number(pageSize) || 50));
  const currentPage = Math.max(1, Number(page) || 1);
  const offset = (currentPage - 1) * limit;
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const rows = await db
    .prepare(
      `SELECT o.id, o.order_code, o.user_id, u.email AS buyer_email,
              o.account_id, o.account_code, o.account_title,
              o.subtotal_vnd, o.coupon_code, o.discount_vnd, o.amount_vnd,
              o.status, o.expires_at, o.paid_at, o.issue_status, o.issue_note,
              o.issue_reported_at, o.admin_note, o.created_at
       FROM orders o
       JOIN users u ON u.id = o.user_id
       ${whereSql}
       ORDER BY o.created_at DESC LIMIT ? OFFSET ?`
    )
    .bind(...params, limit, offset)
    .all();

  return rows.results || [];
}

export async function updateOrderAdmin(db, { orderId, status, issueStatus, adminNote, now = Date.now() }) {
  const order = await db.prepare('SELECT * FROM orders WHERE id = ?').bind(orderId).first();
  if (!order) return { ok: false, status: 404, error: 'order_not_found' };

  let nextStatus = order.status;
  if (status && ['refunded', 'cancelled'].includes(status)) {
    if (status === 'refunded' && order.status !== 'paid') {
      return { ok: false, status: 409, error: 'only_paid_order_can_be_refunded' };
    }
    nextStatus = status;
  }

  let nextIssue = order.issue_status;
  if (issueStatus && ['none', 'reported', 'reviewing', 'resolved', 'rejected'].includes(issueStatus)) {
    nextIssue = issueStatus;
  }

  const nextNote = adminNote !== undefined ? String(adminNote).trim().slice(0, 1000) : order.admin_note;

  if (nextStatus === 'cancelled' && order.status === 'pending') {
    const stmts = [
      db
        .prepare("UPDATE orders SET status = 'cancelled', issue_status = ?, admin_note = ?, updated_at = ? WHERE id = ? AND status = 'pending'")
        .bind(nextIssue, nextNote, now, order.id),
      db
        .prepare(
          `UPDATE accounts_stock
           SET status = 'available', reserved_by_order_id = NULL, reserved_until = 0, updated_at = ?
           WHERE id = ? AND status = 'reserved' AND reserved_by_order_id = ?
             AND EXISTS (SELECT 1 FROM orders WHERE id = ? AND status = 'cancelled' AND updated_at = ?)`
        )
        .bind(now, order.account_id, order.id, order.id, now),
    ];
    if (order.coupon_code) {
      stmts.push(
        db
          .prepare(
            `UPDATE coupons
             SET used_count = MAX(0, used_count - 1)
             WHERE code = ?
               AND EXISTS (SELECT 1 FROM orders WHERE id = ? AND status = 'cancelled' AND updated_at = ?)`
          )
          .bind(order.coupon_code, order.id, now)
      );
    }
    const res = await db.batch(stmts);
    if ((res[0]?.meta?.changes || 0) !== 1) {
      return { ok: false, status: 409, error: 'order_status_changed' };
    }
  } else if (nextStatus === 'refunded' && order.status === 'paid') {
    // Clear delivered credentials on refund; keep stock 'sold' because buyer already saw credentials (admin rotates password manually before relisting).
    const upd = await db
      .prepare(
        `UPDATE orders
         SET status = 'refunded', delivered_credentials_enc = NULL, issue_status = ?, admin_note = ?, updated_at = ?
         WHERE id = ? AND status = 'paid'`
      )
      .bind(nextIssue, nextNote, now, order.id)
      .run();
    if ((upd.meta?.changes || 0) !== 1) {
      return { ok: false, status: 409, error: 'only_paid_order_can_be_refunded' };
    }
  } else {
    await db
      .prepare('UPDATE orders SET status = ?, issue_status = ?, admin_note = ?, updated_at = ? WHERE id = ?')
      .bind(nextStatus, nextIssue, nextNote, now, order.id)
      .run();
  }

  return { ok: true, id: order.id, status: nextStatus, issue_status: nextIssue, admin_note: nextNote };
}

export async function listRecentPayments(db, limit = 50) {
  const res = await db
    .prepare(
      `SELECT id, provider, provider_tx_id, order_id, order_code, transfer_amount,
              transfer_type, transfer_content, bank_gateway, status, created_at
       FROM payments ORDER BY created_at DESC LIMIT ?`
    )
    .bind(Math.min(100, Math.max(1, Number(limit) || 50)))
    .all();
  return res.results || [];
}

export async function getRevenueStats(db, now = Date.now()) {
  const startOfDay = now - (now % 86400000);
  const [totals, refunded, today, stock, issues] = await Promise.all([
    db
      .prepare(
        `SELECT COUNT(*) AS paid_orders, COALESCE(SUM(amount_vnd), 0) AS total_revenue_vnd
         FROM orders WHERE status = 'paid'`
      )
      .first(),
    db
      .prepare(
        `SELECT COUNT(*) AS refunded_orders, COALESCE(SUM(amount_vnd), 0) AS refunded_vnd
         FROM orders WHERE status = 'refunded'`
      )
      .first(),
    db
      .prepare(
        `SELECT COUNT(*) AS today_orders, COALESCE(SUM(amount_vnd), 0) AS today_revenue_vnd
         FROM orders WHERE status = 'paid' AND paid_at >= ?`
      )
      .bind(startOfDay)
      .first(),
    db
      .prepare(
        `SELECT
           SUM(CASE WHEN status = 'available' OR (status = 'reserved' AND reserved_until <= ?) THEN 1 ELSE 0 END) AS available_count,
           SUM(CASE WHEN status = 'sold' THEN 1 ELSE 0 END) AS sold_count
         FROM accounts_stock`
      )
      .bind(now)
      .first(),
    db
      .prepare("SELECT COUNT(*) AS open_issues FROM orders WHERE issue_status IN ('reported', 'reviewing')")
      .first(),
  ]);

  return {
    paid_orders: Number(totals?.paid_orders || 0),
    total_revenue_vnd: Number(totals?.total_revenue_vnd || 0),
    refunded_orders: Number(refunded?.refunded_orders || 0),
    refunded_vnd: Number(refunded?.refunded_vnd || 0),
    today_orders: Number(today?.today_orders || 0),
    today_revenue_vnd: Number(today?.today_revenue_vnd || 0),
    available_stock: Number(stock?.available_count || 0),
    sold_stock: Number(stock?.sold_count || 0),
    open_issues: Number(issues?.open_issues || 0),
  };
}

// --- Settings & Audit Logs ---

export async function getSettings(db, env = {}) {
  const res = await db.prepare('SELECT key, value FROM settings').all();
  const map = {};
  for (const row of res.results || []) {
    map[row.key] = row.value;
  }
  return {
    shop_name: map.shop_name || env.SHOP_NAME || 'FF Zone Shop',
    support_zalo: map.support_zalo || env.SUPPORT_ZALO || '',
    support_facebook: map.support_facebook || env.SUPPORT_FACEBOOK || '',
    support_telegram: map.support_telegram || env.SUPPORT_TELEGRAM || '',
    announcement: map.announcement ?? '',
  };
}

const ALLOWED_SETTING_KEYS = new Set([
  'shop_name',
  'support_zalo',
  'support_facebook',
  'support_telegram',
  'announcement',
]);

export async function updateSettings(db, { entries, actorId, now = Date.now() }) {
  for (const [key, rawValue] of Object.entries(entries || {})) {
    if (!ALLOWED_SETTING_KEYS.has(key)) continue;
    const value = String(rawValue ?? '').trim().slice(0, 500);
    if (key.startsWith('support_') && value && !isSafeHttpUrl(value)) {
      throw new Error(`Invalid URL for ${key}`);
    }
    await db
      .prepare(
        `INSERT INTO settings (key, value, updated_by, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at`
      )
      .bind(key, value, actorId, now)
      .run();
  }
  return getSettings(db);
}

export async function writeAuditLog(
  db,
  { actorId = 'system', actorRole = 'system', action, targetType = '', targetId = '', meta = {}, ipHash = '', now = Date.now() }
) {
  await db
    .prepare(
      `INSERT INTO audit_logs (id, actor_id, actor_role, action, target_type, target_id, meta_json, ip_hash, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      randomId(),
      String(actorId),
      String(actorRole),
      String(action).slice(0, 80),
      String(targetType).slice(0, 40),
      String(targetId).slice(0, 80),
      JSON.stringify(meta || {}).slice(0, 2000),
      String(ipHash).slice(0, 80),
      now
    )
    .run();
}
