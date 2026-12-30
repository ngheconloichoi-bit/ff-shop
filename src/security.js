// Pure ESM Web Crypto security primitives (Cloudflare Workers + Node 20+ compatible, 0 deps)

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const SESSION_COOKIE_NAME = 'ff_sid';
// Cloudflare Workers Web Crypto caps PBKDF2 iterations at 100,000.
export const PBKDF2_ITERATIONS = 100000;
const CRED_AAD = encoder.encode('ffshop:cred:v1');
const ORDER_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function randomBytes(length) {
  const buf = new Uint8Array(length);
  crypto.getRandomValues(buf);
  return buf;
}

export function randomHex(byteLength = 32) {
  return bytesToHex(randomBytes(byteLength));
}

export function randomId() {
  return crypto.randomUUID();
}

export function generateOrderCode(prefix = 'FF', length = 8) {
  const bytes = randomBytes(length);
  let out = prefix;
  for (let i = 0; i < length; i++) {
    out += ORDER_CODE_ALPHABET[bytes[i] % ORDER_CODE_ALPHABET.length];
  }
  return out;
}

export function generateAccountCode(prefix = 'FF') {
  return `${prefix}-${generateOrderCode('', 6)}`;
}

export function bytesToHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

export function toBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function fromBase64(str) {
  const binary = atob(str);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export async function sha256Bytes(input) {
  const data = typeof input === 'string' ? encoder.encode(input) : input;
  const digest = await crypto.subtle.digest('SHA-256', data);
  return new Uint8Array(digest);
}

export async function sha256Hex(input) {
  return bytesToHex(await sha256Bytes(input));
}

export function timingSafeEqual(a, b) {
  const bufA = typeof a === 'string' ? encoder.encode(a) : a;
  const bufB = typeof b === 'string' ? encoder.encode(b) : b;
  const maxLen = Math.max(bufA.length, bufB.length);
  let diff = bufA.length ^ bufB.length;
  for (let i = 0; i < maxLen; i++) {
    diff |= (bufA[i] ?? 0) ^ (bufB[i] ?? 0);
  }
  return diff === 0;
}

// --- Password hashing (PBKDF2-SHA256) ---

export async function hashPassword(password, iterations = PBKDF2_ITERATIONS) {
  if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
    throw new Error('Password must be 8-128 characters');
  }
  if (!Number.isInteger(iterations) || iterations < 10000 || iterations > 100000) {
    throw new Error('Invalid PBKDF2 iteration count');
  }
  const salt = randomBytes(16);
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    encoder.encode(password),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const derived = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    keyMaterial,
    256
  );
  return `pbkdf2$sha256$${iterations}$${toBase64(salt)}$${toBase64(new Uint8Array(derived))}`;
}

export async function verifyPassword(password, storedHash) {
  if (typeof password !== 'string' || typeof storedHash !== 'string') return false;
  const parts = storedHash.split('$');
  if (parts.length !== 5 || parts[0] !== 'pbkdf2' || parts[1] !== 'sha256') return false;
  const iterations = Number(parts[2]);
  if (!Number.isInteger(iterations) || iterations < 10000 || iterations > 100000) return false;

  let salt;
  let expected;
  try {
    salt = fromBase64(parts[3]);
    expected = fromBase64(parts[4]);
  } catch {
    return false;
  }
  if (salt.length < 8 || expected.length !== 32) return false;

  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    encoder.encode(password),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const derived = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    keyMaterial,
    256
  );
  return timingSafeEqual(new Uint8Array(derived), expected);
}

// --- AES-256-GCM encryption for account credentials ---

async function deriveAesKey(masterSecret, usages) {
  if (typeof masterSecret !== 'string' || masterSecret.length < 32) {
    throw new Error('CRED_ENC_KEY secret must be at least 32 characters');
  }
  const rawKey = await sha256Bytes(`ffshop:aes256:v1:${masterSecret}`);
  return crypto.subtle.importKey('raw', rawKey, { name: 'AES-GCM' }, false, usages);
}

export async function encryptCredentials(credentials, masterSecret) {
  if (!credentials || typeof credentials !== 'object') {
    throw new Error('Credentials payload must be an object');
  }
  const key = await deriveAesKey(masterSecret, ['encrypt']);
  const iv = randomBytes(12);
  const plaintext = encoder.encode(JSON.stringify(credentials));
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: CRED_AAD },
    key,
    plaintext
  );
  return `v1.${toBase64(iv)}.${toBase64(new Uint8Array(encrypted))}`;
}

export async function decryptCredentials(ciphertext, masterSecret) {
  if (typeof ciphertext !== 'string') {
    throw new Error('Invalid encrypted credentials');
  }
  const parts = ciphertext.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') {
    throw new Error('Unsupported credential cipher format');
  }
  const iv = fromBase64(parts[1]);
  const data = fromBase64(parts[2]);
  if (iv.length !== 12 || data.length < 17) {
    throw new Error('Malformed credential cipher payload');
  }
  const key = await deriveAesKey(masterSecret, ['decrypt']);
  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv, additionalData: CRED_AAD },
    key,
    data
  );
  return JSON.parse(decoder.decode(decrypted));
}

// --- Cookies & CSRF ---

export function parseCookies(cookieHeader) {
  const out = Object.create(null);
  if (!cookieHeader || typeof cookieHeader !== 'string') return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(rawVal);
    } catch {
      out[key] = rawVal;
    }
  }
  return out;
}

export function buildSessionCookie(rawToken, { maxAgeSec = 604800, secure = true } = {}) {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(rawToken)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSec))}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export function buildClearSessionCookie({ secure = true } = {}) {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export function verifyCsrf(request, session) {
  const method = (request.method || 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return { ok: true };
  }
  const secFetchSite = (request.headers.get('Sec-Fetch-Site') || '').trim().toLowerCase();
  if (secFetchSite === 'cross-site') {
    return { ok: false, reason: 'cross_site_blocked' };
  }
  const origin = request.headers.get('Origin');
  if (origin) {
    try {
      const reqOrigin = new URL(request.url).origin;
      if (origin !== reqOrigin) {
        return { ok: false, reason: 'origin_mismatch' };
      }
    } catch {
      return { ok: false, reason: 'invalid_origin' };
    }
  }
  if (!session || !session.csrf_token) {
    return { ok: false, reason: 'missing_session' };
  }
  const headerToken = request.headers.get('X-CSRF-Token') || '';
  if (!headerToken || !timingSafeEqual(headerToken, session.csrf_token)) {
    return { ok: false, reason: 'csrf_mismatch' };
  }
  return { ok: true };
}

// --- SePay Webhook Authentication ---

export function verifySepayAuth(request, envSecret) {
  if (typeof envSecret !== 'string' || envSecret.length < 8) {
    return { ok: false, reason: 'webhook_secret_not_configured' };
  }
  const auth = (request.headers.get('Authorization') || '').trim();
  const altHeader = (request.headers.get('X-Sepay-Secret') || '').trim();

  let provided = '';
  if (auth) {
    const match = auth.match(/^(?:Apikey|Bearer)\s+(.+)$/i);
    if (match) provided = match[1].trim();
  }
  if (!provided && altHeader) {
    provided = altHeader;
  }
  if (!provided) {
    return { ok: false, reason: 'missing_auth' };
  }
  if (!timingSafeEqual(provided, envSecret)) {
    return { ok: false, reason: 'invalid_secret' };
  }
  return { ok: true };
}

// --- Optional Cloudflare Turnstile ---

export async function verifyTurnstile(token, remoteIp, env, fetchImpl = fetch) {
  const secret = env?.TURNSTILE_SECRET_KEY;
  if (!secret) {
    return { ok: true, skipped: true };
  }
  if (!token || typeof token !== 'string' || token.length > 2048) {
    return { ok: false, reason: 'missing_turnstile_token' };
  }
  const body = new URLSearchParams();
  body.set('secret', secret);
  body.set('response', token);
  if (remoteIp) body.set('remoteip', remoteIp);

  const res = await fetchImpl('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  if (!res.ok) {
    return { ok: false, reason: 'turnstile_http_error' };
  }
  const data = await res.json();
  return data && data.success === true
    ? { ok: true }
    : { ok: false, reason: 'turnstile_failed' };
}

// --- D1-backed Rate Limiter ---

export async function checkRateLimit(db, { scope, key, limit, windowSec, now = Date.now() }) {
  if (!scope || !key || !Number.isInteger(limit) || limit < 1 || !Number.isFinite(windowSec) || windowSec < 1) {
    throw new Error('Invalid rate limit parameters');
  }
  const windowMs = Math.floor(windowSec * 1000);
  const windowStart = Math.floor(now / windowMs) * windowMs;
  const resetAt = windowStart + windowMs;
  const bucketKey = `${scope}:${key}:${windowStart}`;

  await db
    .prepare(
      `INSERT INTO rate_limits (bucket_key, hits, reset_at)
       VALUES (?, 1, ?)
       ON CONFLICT(bucket_key) DO UPDATE SET hits = hits + 1`
    )
    .bind(bucketKey, resetAt)
    .run();

  const row = await db
    .prepare('SELECT hits, reset_at FROM rate_limits WHERE bucket_key = ?')
    .bind(bucketKey)
    .first();

  const hits = Number(row?.hits || 1);
  // Opportunistic cleanup of expired buckets (~5% of calls)
  if ((now % 20) === 0) {
    await db.prepare('DELETE FROM rate_limits WHERE reset_at <= ?').bind(now).run();
  }
  return {
    allowed: hits <= limit,
    hits,
    remaining: Math.max(0, limit - hits),
    resetAt,
  };
}

// --- Request/Input Helpers & Security Headers ---

export function getClientIp(request) {
  const cfIp = request.headers.get('CF-Connecting-IP');
  if (cfIp) return cfIp.trim();
  const xff = request.headers.get('X-Forwarded-For');
  if (xff) return xff.split(',')[0].trim();
  return '127.0.0.1';
}

export async function hashIp(ip, salt = 'ffshop-ip') {
  return sha256Hex(`${salt}:${ip || 'unknown'}`);
}

export function normalizeEmail(email) {
  if (typeof email !== 'string') return null;
  const cleaned = email.trim().toLowerCase();
  if (cleaned.length < 5 || cleaned.length > 254) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(cleaned)) return null;
  return cleaned;
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function isSafeHttpUrl(value) {
  if (!value) return true;
  if (typeof value !== 'string' || value.length > 500) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function isPrivateOrInternalHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) {
    return true;
  }
  // Reject IPv6 loopback, unique local (fc/fd), link-local (fe80::), IPv4-mapped (::ffff:)
  if (h.includes(':')) {
    if (
      h === '::1' ||
      h === '::' ||
      h.startsWith('fc') ||
      h.startsWith('fd') ||
      h.startsWith('fe80') ||
      h.startsWith('::ffff:')
    ) {
      return true;
    }
    return true; // Disallow raw IPv6 literals for external image links
  }
  // Require a dotted public hostname (blocks bare internal names & integer/hex IP tricks)
  if (!h.includes('.') || /^\d+$/.test(h) || /^0x[0-9a-f]+$/i.test(h)) {
    return true;
  }
  // Check dotted IPv4 literals (including octal/hex octet attempts)
  const parts = h.split('.');
  if (parts.length === 4 && parts.every((p) => /^(?:0x[0-9a-f]+|\d+)$/i.test(p))) {
    const nums = parts.map((p) => (p.startsWith('0x') ? parseInt(p, 16) : p.startsWith('0') && p.length > 1 ? parseInt(p, 8) : Number(p)));
    if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = nums;
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      a >= 224
    ) {
      return true;
    }
  }
  return false;
}

export function isSafeExternalImageUrl(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed.length < 12 || trimmed.length > 1000) return false;
  if (/[\s"'<>`\\]/.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    if (isPrivateOrInternalHost(parsed.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

export function applySecurityHeaders(headers, { isHtml = false } = {}) {
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Frame-Options', 'DENY');
  headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (isHtml) {
    headers.set(
      'Content-Security-Policy',
      [
        "default-src 'self'",
        "img-src 'self' data: https:",
        "script-src 'self' 'unsafe-inline' https://challenges.cloudflare.com",
        "style-src 'self' 'unsafe-inline'",
        "frame-src https://challenges.cloudflare.com",
        "connect-src 'self'",
        "base-uri 'self'",
        "form-action 'self'",
        "frame-ancestors 'none'",
      ].join('; ')
    );
  }
  return headers;
}
