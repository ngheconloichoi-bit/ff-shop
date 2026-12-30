// HTTP API router for FF Shop (0 dependencies, pure ESM)

import {
  SESSION_COOKIE_NAME,
  applySecurityHeaders,
  buildClearSessionCookie,
  buildSessionCookie,
  checkRateLimit,
  getClientIp,
  hashIp,
  hashPassword,
  normalizeEmail,
  parseCookies,
  randomHex,
  verifyCsrf,
  verifyPassword,
  verifySepayAuth,
  verifyTurnstile,
} from './security.js';
import {
  SESSION_TTL_MS,
  bulkImportAccounts,
  cancelPendingOrder,
  createAccount,
  createCoupon,
  createOrderAtomic,
  createSession,
  createUser,
  deleteSession,
  evaluateCoupon,
  getAccountForManagement,
  getCouponByCode,
  getOrderDetail,
  getPublicAccountByIdOrCode,
  getPublicStockSummary,
  getRevenueStats,
  getSessionWithUser,
  getSettings,
  getUserByEmail,
  getUserById,
  listAdminOrders,
  listCoupons,
  listManageAccounts,
  listPublicAccounts,
  listRecentPayments,
  listUserOrders,
  listUsersAdmin,
  processSepayPayment,
  reportOrderIssue,
  toggleCoupon,
  updateAccount,
  updateOrderAdmin,
  updateSettings,
  updateUserRoleAdmin,
  writeAuditLog,
} from './storage.js';
import {
  buildVietQrInfo,
  formatIssueReportedTelegram,
  formatOrderPaidTelegram,
  parseSepayWebhookPayload,
  sendTelegramAlert,
} from './payments.js';
import { parseAccountsCsv } from './csv.js';

// Tracks D1 instances where bootstrap check already verified an admin exists.
const bootstrappedDbs = new WeakSet();
// Lazily computed inside request scope (Cloudflare Workers forbids crypto.getRandomValues at top-level).
let dummyHashPromise = null;
function getDummyHash() {
  if (!dummyHashPromise) {
    dummyHashPromise = hashPassword('dummy-timing-guard-password-00');
  }
  return dummyHashPromise;
}

export function getNow(env) {
  return typeof env?.__now === 'function' ? Number(env.__now()) : Date.now();
}

function isSecureRequest(request) {
  try {
    return new URL(request.url).protocol === 'https:';
  } catch {
    return true;
  }
}

export function jsonResponse(data, status = 200, extraHeaders = {}) {
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  applySecurityHeaders(headers);
  return new Response(JSON.stringify(data), { status, headers });
}

async function readJsonBody(request, maxBytes = 256 * 1024) {
  const raw = await request.text();
  if (raw.length > maxBytes) {
    throw { status: 413, error: 'payload_too_large' };
  }
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw { status: 400, error: 'invalid_json' };
  }
}

export async function ensureBootstrapAdmin(db, env, now) {
  if (!db || bootstrappedDbs.has(db)) return;
  const existingAdmin = await db
    .prepare("SELECT id FROM users WHERE role = 'admin' LIMIT 1")
    .first();
  if (existingAdmin) {
    bootstrappedDbs.add(db);
    return;
  }

  const email = normalizeEmail(env?.ADMIN_EMAIL);
  const password = typeof env?.ADMIN_PASSWORD === 'string' ? env.ADMIN_PASSWORD : '';
  if (!email || password.length < 8) return;

  const existingByEmail = await getUserByEmail(db, email);
  if (existingByEmail) {
    // Do not elevate an already-registered non-admin email silently; mark checked only if admin exists.
    return;
  }

  const passwordHash = await hashPassword(password);
  const admin = await createUser(db, {
    email,
    passwordHash,
    displayName: 'Admin',
    role: 'admin',
    now,
  });
  await writeAuditLog(db, {
    actorId: admin.id,
    actorRole: 'admin',
    action: 'admin_bootstrap',
    targetType: 'user',
    targetId: admin.id,
    meta: { email },
    now,
  });
  bootstrappedDbs.add(db);
}

async function resolveSession(request, env, now) {
  const cookies = parseCookies(request.headers.get('Cookie') || '');
  const rawToken = cookies[SESSION_COOKIE_NAME];
  if (!rawToken) return { session: null, rawToken: null };
  const session = await getSessionWithUser(env.DB, rawToken, now);
  return { session, rawToken };
}

function requireAuth(session, request, { requireCsrf = true, roles = null } = {}) {
  if (!session) {
    return jsonResponse({ error: 'unauthorized' }, 401);
  }
  if (roles && !roles.includes(session.user.role)) {
    return jsonResponse({ error: 'forbidden' }, 403);
  }
  if (requireCsrf) {
    const csrf = verifyCsrf(request, session);
    if (!csrf.ok) {
      return jsonResponse({ error: csrf.reason || 'csrf_failed' }, 403);
    }
  }
  return null;
}

function requireCredKey(env) {
  const key = env?.CRED_ENC_KEY;
  if (typeof key !== 'string' || key.length < 32) {
    throw { status: 500, error: 'cred_enc_key_not_configured' };
  }
  return key;
}

function runBackground(ctx, promise) {
  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(promise);
    return null;
  }
  return promise;
}

export async function handleApiRequest(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();
  const now = getNow(env);
  const db = env.DB;

  if (!db) {
    return jsonResponse({ error: 'database_not_configured' }, 500);
  }

  try {
    // Ensure bootstrap admin runs before auth routes so ADMIN_EMAIL cannot be pre-registered.
    if (path.startsWith('/api/auth/') || path === '/api/health') {
      await ensureBootstrapAdmin(db, env, now);
    }

    // --- Public Health & Config ---
    if (path === '/api/health' && method === 'GET') {
      const settings = await getSettings(db, env);
      return jsonResponse({ ok: true, shop_name: settings.shop_name });
    }

    if (path === '/api/config' && method === 'GET') {
      const settings = await getSettings(db, env);
      const qr = buildVietQrInfo({ amount_vnd: 0, order_code: '' }, env);
      return jsonResponse({
        shop_name: settings.shop_name,
        support_zalo: settings.support_zalo,
        support_facebook: settings.support_facebook,
        support_telegram: settings.support_telegram,
        announcement: settings.announcement,
        turnstile_site_key: env.TURNSTILE_SITE_KEY || '',
        payment_configured: qr.configured,
      });
    }

    if (path === '/api/stats/public' && method === 'GET') {
      return jsonResponse(await getPublicStockSummary(db, now));
    }

    // --- Public Accounts Catalog (no login required, ZERO credentials exposed) ---
    if (path === '/api/accounts' && method === 'GET') {
      const data = await listPublicAccounts(db, {
        q: url.searchParams.get('q') || '',
        loginType: url.searchParams.get('login_type') || '',
        rank: url.searchParams.get('rank') || '',
        minPrice: url.searchParams.get('min_price') || 0,
        maxPrice: url.searchParams.get('max_price') || 0,
        sort: url.searchParams.get('sort') || 'newest',
        includeSold: url.searchParams.get('include_sold') === '1',
        page: url.searchParams.get('page') || 1,
        pageSize: url.searchParams.get('page_size') || 24,
        now,
      });
      return jsonResponse(data);
    }

    const pubAccMatch = path.match(/^\/api\/accounts\/([^/]+)$/);
    if (pubAccMatch && method === 'GET') {
      const acc = await getPublicAccountByIdOrCode(db, decodeURIComponent(pubAccMatch[1]), now);
      if (!acc) return jsonResponse({ error: 'account_not_found' }, 404);
      return jsonResponse({ account: acc });
    }

    // --- SePay Webhook (API key auth, no session/CSRF) ---
    if (path === '/api/webhooks/sepay' && method === 'POST') {
      const authCheck = verifySepayAuth(request, env.SEPAY_WEBHOOK_SECRET);
      if (!authCheck.ok) {
        return jsonResponse({ success: false, error: authCheck.reason }, 401);
      }

      const body = await readJsonBody(request, 128 * 1024);
      const parsed = parseSepayWebhookPayload(body);
      if (!parsed.ok) {
        return jsonResponse({ success: false, error: parsed.error }, 400);
      }

      // Strict bank account check when SEPAY_ACCOUNT_NUMBER is configured (fail closed on missing or mismatch)
      const expectedAcc = String(env.SEPAY_ACCOUNT_NUMBER || '').trim();
      if (expectedAcc) {
        if (!parsed.data.accountNumber) {
          return jsonResponse({ success: false, matched: false, error: 'missing_account_number' }, 400);
        }
        if (parsed.data.accountNumber !== expectedAcc) {
          return jsonResponse({ success: false, matched: false, error: 'account_number_mismatch' }, 400);
        }
      }

      const result = await processSepayPayment(db, {
        ...parsed.data,
        rawPayload: JSON.stringify(body),
        now,
      });

      if (result.matched && result.order) {
        const buyer = await getUserById(db, result.order.user_id);
        await writeAuditLog(db, {
          actorId: 'webhook:sepay',
          actorRole: 'system',
          action: 'order_paid_auto_delivered',
          targetType: 'order',
          targetId: result.order.id,
          meta: { order_code: result.order.order_code, amount_vnd: result.order.amount_vnd, tx: parsed.data.providerTxId },
          now,
        });
        const alertPromise = sendTelegramAlert(env, formatOrderPaidTelegram(result.order, buyer?.email || ''));
        const pending = runBackground(ctx, alertPromise);
        if (pending) await pending;
      }

      return jsonResponse({
        success: true,
        duplicate: Boolean(result.duplicate),
        matched: Boolean(result.matched),
        paymentStatus: result.paymentStatus,
        orderId: result.order?.id || result.orderId || null,
      });
    }

    // --- Auth Endpoints ---
    const { session, rawToken } = await resolveSession(request, env, now);
    const clientIp = getClientIp(request);
    const ipHash = await hashIp(clientIp, env.CRED_ENC_KEY || 'ffshop-ip');

    if (path === '/api/auth/me' && method === 'GET') {
      if (!session) return jsonResponse({ user: null, csrf_token: null });
      return jsonResponse({ user: session.user, csrf_token: session.csrf_token });
    }

    if (path === '/api/auth/register' && method === 'POST') {
      const rl = await checkRateLimit(db, { scope: 'register', key: ipHash, limit: 10, windowSec: 900, now });
      if (!rl.allowed) return jsonResponse({ error: 'rate_limited', reset_at: rl.resetAt }, 429);

      const body = await readJsonBody(request, 16 * 1024);
      const ts = await verifyTurnstile(body.turnstile_token, clientIp, env, env.__fetch || fetch);
      if (!ts.ok) return jsonResponse({ error: ts.reason }, 400);

      const email = normalizeEmail(body.email);
      if (!email) return jsonResponse({ error: 'invalid_email' }, 400);
      const password = String(body.password || '');
      if (password.length < 8 || password.length > 128) {
        return jsonResponse({ error: 'password_must_be_8_to_128_chars' }, 400);
      }

      const existing = await getUserByEmail(db, email);
      if (existing) return jsonResponse({ error: 'email_already_registered' }, 409);

      const passwordHash = await hashPassword(password);
      // Always create as 'customer' — ignore any role supplied by client
      const user = await createUser(db, {
        email,
        passwordHash,
        displayName: body.display_name || email.split('@')[0],
        role: 'customer',
        now,
      });

      const sessionToken = randomHex(32);
      const csrfToken = randomHex(24);
      await createSession(db, {
        userId: user.id,
        rawToken: sessionToken,
        csrfToken,
        ipHash,
        userAgent: request.headers.get('User-Agent') || '',
        ttlMs: SESSION_TTL_MS,
        now,
      });

      return jsonResponse(
        { user, csrf_token: csrfToken },
        201,
        { 'Set-Cookie': buildSessionCookie(sessionToken, { maxAgeSec: SESSION_TTL_MS / 1000, secure: isSecureRequest(request) }) }
      );
    }

    if (path === '/api/auth/login' && method === 'POST') {
      const rlIp = await checkRateLimit(db, { scope: 'login_ip', key: ipHash, limit: 15, windowSec: 900, now });
      if (!rlIp.allowed) return jsonResponse({ error: 'rate_limited', reset_at: rlIp.resetAt }, 429);

      const body = await readJsonBody(request, 16 * 1024);
      const ts = await verifyTurnstile(body.turnstile_token, clientIp, env, env.__fetch || fetch);
      if (!ts.ok) return jsonResponse({ error: ts.reason }, 400);

      const email = normalizeEmail(body.email);
      const password = String(body.password || '');
      if (!email || !password) return jsonResponse({ error: 'invalid_credentials' }, 401);

      const rlEmail = await checkRateLimit(db, { scope: 'login_email', key: email, limit: 10, windowSec: 900, now });
      if (!rlEmail.allowed) return jsonResponse({ error: 'rate_limited', reset_at: rlEmail.resetAt }, 429);

      const userRow = await getUserByEmail(db, email);
      const dummyHash = await getDummyHash();
      const valid = userRow && userRow.is_active
        ? await verifyPassword(password, userRow.password_hash)
        : await verifyPassword(password, dummyHash).then(() => false);

      if (!valid) {
        return jsonResponse({ error: 'invalid_credentials' }, 401);
      }

      const sessionToken = randomHex(32);
      const csrfToken = randomHex(24);
      await createSession(db, {
        userId: userRow.id,
        rawToken: sessionToken,
        csrfToken,
        ipHash,
        userAgent: request.headers.get('User-Agent') || '',
        ttlMs: SESSION_TTL_MS,
        now,
      });

      if (userRow.role === 'admin' || userRow.role === 'ctv') {
        await writeAuditLog(db, {
          actorId: userRow.id,
          actorRole: userRow.role,
          action: 'staff_login',
          targetType: 'user',
          targetId: userRow.id,
          ipHash,
          now,
        });
      }

      return jsonResponse(
        {
          user: {
            id: userRow.id,
            email: userRow.email,
            display_name: userRow.display_name,
            role: userRow.role,
          },
          csrf_token: csrfToken,
        },
        200,
        { 'Set-Cookie': buildSessionCookie(sessionToken, { maxAgeSec: SESSION_TTL_MS / 1000, secure: isSecureRequest(request) }) }
      );
    }

    if (path === '/api/auth/logout' && method === 'POST') {
      const authErr = requireAuth(session, request, { requireCsrf: true });
      if (authErr) return authErr;
      await deleteSession(db, rawToken);
      return jsonResponse(
        { ok: true },
        200,
        { 'Set-Cookie': buildClearSessionCookie({ secure: isSecureRequest(request) }) }
      );
    }

    // --- Customer Checkout, Coupon Preview & Orders ---
    if (path === '/api/coupons/preview' && method === 'POST') {
      const authErr = requireAuth(session, request, { requireCsrf: true });
      if (authErr) return authErr;
      const body = await readJsonBody(request, 8 * 1024);
      const acc = await getPublicAccountByIdOrCode(db, String(body.account_id || ''), now);
      if (!acc) return jsonResponse({ error: 'account_not_found' }, 404);
      const coupon = await getCouponByCode(db, body.coupon_code);
      const check = evaluateCoupon(coupon, acc.price_vnd, now);
      return jsonResponse({
        valid: check.valid,
        reason: check.reason,
        subtotal_vnd: acc.price_vnd,
        discount_vnd: check.discountVnd,
        final_amount_vnd: Math.max(1000, acc.price_vnd - check.discountVnd),
      });
    }

    if (path === '/api/orders' && method === 'POST') {
      const authErr = requireAuth(session, request, { requireCsrf: true });
      if (authErr) return authErr;

      const rl = await checkRateLimit(db, { scope: 'order_create', key: session.user.id, limit: 20, windowSec: 600, now });
      if (!rl.allowed) return jsonResponse({ error: 'rate_limited', reset_at: rl.resetAt }, 429);

      const body = await readJsonBody(request, 8 * 1024);
      const accountId = String(body.account_id || '').trim();
      if (!accountId) return jsonResponse({ error: 'missing_account_id' }, 400);

      const created = await createOrderAtomic(db, {
        userId: session.user.id,
        accountId,
        couponCode: body.coupon_code || '',
        now,
      });
      if (!created.ok) {
        return jsonResponse({ error: created.error }, created.status || 409);
      }

      return jsonResponse(
        {
          order: created.order,
          payment: buildVietQrInfo(created.order, env),
        },
        201
      );
    }

    if (path === '/api/orders' && method === 'GET') {
      const authErr = requireAuth(session, request, { requireCsrf: false });
      if (authErr) return authErr;
      const orders = await listUserOrders(db, {
        userId: session.user.id,
        page: url.searchParams.get('page') || 1,
        pageSize: url.searchParams.get('page_size') || 20,
        now,
      });
      return jsonResponse({ orders });
    }

    const orderCancelMatch = path.match(/^\/api\/orders\/([^/]+)\/cancel$/);
    if (orderCancelMatch && method === 'POST') {
      const authErr = requireAuth(session, request, { requireCsrf: true });
      if (authErr) return authErr;
      const res = await cancelPendingOrder(db, {
        orderId: decodeURIComponent(orderCancelMatch[1]),
        userId: session.user.id,
        now,
      });
      if (!res.ok) return jsonResponse({ error: res.error }, res.status || 400);
      return jsonResponse({ ok: true });
    }

    const orderIssueMatch = path.match(/^\/api\/orders\/([^/]+)\/issue$/);
    if (orderIssueMatch && method === 'POST') {
      const authErr = requireAuth(session, request, { requireCsrf: true });
      if (authErr) return authErr;
      const body = await readJsonBody(request, 16 * 1024);
      const res = await reportOrderIssue(db, {
        orderId: decodeURIComponent(orderIssueMatch[1]),
        userId: session.user.id,
        note: body.note,
        now,
      });
      if (!res.ok) return jsonResponse({ error: res.error }, res.status || 400);

      await writeAuditLog(db, {
        actorId: session.user.id,
        actorRole: session.user.role,
        action: 'order_issue_reported',
        targetType: 'order',
        targetId: res.order.id,
        meta: { order_code: res.order.order_code },
        ipHash,
        now,
      });
      const alertPromise = sendTelegramAlert(env, formatIssueReportedTelegram(res.order, session.user.email));
      const pending = runBackground(ctx, alertPromise);
      if (pending) await pending;

      return jsonResponse({ ok: true, order: res.order });
    }

    const orderDetailMatch = path.match(/^\/api\/orders\/([^/]+)$/);
    if (orderDetailMatch && method === 'GET') {
      const authErr = requireAuth(session, request, { requireCsrf: false });
      if (authErr) return authErr;
      const res = await getOrderDetail(db, {
        orderId: decodeURIComponent(orderDetailMatch[1]),
        actor: session.user,
        masterSecret: requireCredKey(env),
        now,
      });
      if (!res.ok) return jsonResponse({ error: res.error }, res.status || 404);
      const payment = res.order.status === 'pending' ? buildVietQrInfo(res.order, env) : null;
      return jsonResponse({ order: res.order, payment });
    }

    // --- Staff Stock Management (Admin + CTV, strict RBAC) ---
    if (path === '/api/manage/accounts' && method === 'GET') {
      const authErr = requireAuth(session, request, { requireCsrf: false, roles: ['admin', 'ctv'] });
      if (authErr) return authErr;
      const data = await listManageAccounts(db, {
        actor: session.user,
        status: url.searchParams.get('status') || '',
        q: url.searchParams.get('q') || '',
        page: url.searchParams.get('page') || 1,
        pageSize: url.searchParams.get('page_size') || 50,
        now,
      });
      return jsonResponse(data);
    }

    if (path === '/api/manage/accounts' && method === 'POST') {
      const authErr = requireAuth(session, request, { requireCsrf: true, roles: ['admin', 'ctv'] });
      if (authErr) return authErr;
      const body = await readJsonBody(request, 64 * 1024);
      const credentials = body.credentials || {
        username: body.username,
        password: body.password,
        recovery: body.recovery,
        login_type: body.login_type,
      };
      const account = await createAccount(db, {
        data: body,
        credentials,
        masterSecret: requireCredKey(env),
        actorId: session.user.id,
        now,
      });
      await writeAuditLog(db, {
        actorId: session.user.id,
        actorRole: session.user.role,
        action: 'account_created',
        targetType: 'account',
        targetId: account.id,
        meta: { code: account.code, price_vnd: account.price_vnd },
        ipHash,
        now,
      });
      return jsonResponse({ account }, 201);
    }

    if (path === '/api/manage/accounts/import-csv' && method === 'POST') {
      const authErr = requireAuth(session, request, { requireCsrf: true, roles: ['admin', 'ctv'] });
      if (authErr) return authErr;

      const contentType = (request.headers.get('Content-Type') || '').toLowerCase();
      let csvText = '';
      let defaultPriceVnd = 0;
      let defaultTitle = '';
      let defaultImageUrl = '';
      if (contentType.includes('application/json')) {
        const body = await readJsonBody(request, 512 * 1024);
        csvText = String(body.csv || '');
        defaultPriceVnd = Number(body.default_price_vnd || 0);
        defaultTitle = String(body.default_title || '');
        defaultImageUrl = String(body.default_image_url || '');
      } else {
        csvText = await request.text();
        if (csvText.length > 512 * 1024) return jsonResponse({ error: 'payload_too_large' }, 413);
      }

      const parsed = parseAccountsCsv(csvText, { defaultPriceVnd, defaultTitle, defaultImageUrl });
      const imported = await bulkImportAccounts(db, {
        rows: parsed.rows,
        masterSecret: requireCredKey(env),
        actorId: session.user.id,
        now,
      });
      await writeAuditLog(db, {
        actorId: session.user.id,
        actorRole: session.user.role,
        action: 'accounts_csv_imported',
        targetType: 'account',
        meta: { inserted: imported.insertedCount, errors: parsed.parseErrors.length + imported.errors.length },
        ipHash,
        now,
      });
      return jsonResponse({
        insertedCount: imported.insertedCount,
        errors: [...parsed.parseErrors, ...imported.errors],
      });
    }

    const manageAccMatch = path.match(/^\/api\/manage\/accounts\/([^/]+)$/);
    if (manageAccMatch && method === 'GET') {
      const authErr = requireAuth(session, request, { requireCsrf: false, roles: ['admin', 'ctv'] });
      if (authErr) return authErr;
      const res = await getAccountForManagement(db, {
        id: decodeURIComponent(manageAccMatch[1]),
        actor: session.user,
        masterSecret: requireCredKey(env),
        now,
      });
      if (!res.ok) return jsonResponse({ error: res.error }, res.status || 404);
      return jsonResponse({ account: res.account });
    }

    if (manageAccMatch && method === 'PATCH') {
      const authErr = requireAuth(session, request, { requireCsrf: true, roles: ['admin', 'ctv'] });
      if (authErr) return authErr;
      const body = await readJsonBody(request, 64 * 1024);
      const credentials =
        body.credentials ||
        (body.username || body.password
          ? { username: body.username, password: body.password, recovery: body.recovery || '', login_type: body.login_type }
          : null);
      const res = await updateAccount(db, {
        id: decodeURIComponent(manageAccMatch[1]),
        patch: body,
        credentials,
        masterSecret: requireCredKey(env),
        actor: session.user,
        now,
      });
      if (!res.ok) return jsonResponse({ error: res.error }, res.status || 400);
      await writeAuditLog(db, {
        actorId: session.user.id,
        actorRole: session.user.role,
        action: 'account_updated',
        targetType: 'account',
        targetId: res.account.id,
        ipHash,
        now,
      });
      return jsonResponse({ account: res.account });
    }

    // --- Admin-ONLY Routes (CTV strictly blocked with 403) ---
    if (path === '/api/admin/stats' && method === 'GET') {
      const authErr = requireAuth(session, request, { requireCsrf: false, roles: ['admin'] });
      if (authErr) return authErr;
      return jsonResponse({ stats: await getRevenueStats(db, now) });
    }

    if (path === '/api/admin/orders' && method === 'GET') {
      const authErr = requireAuth(session, request, { requireCsrf: false, roles: ['admin'] });
      if (authErr) return authErr;
      const orders = await listAdminOrders(db, {
        status: url.searchParams.get('status') || '',
        issueStatus: url.searchParams.get('issue_status') || '',
        q: url.searchParams.get('q') || '',
        page: url.searchParams.get('page') || 1,
        pageSize: url.searchParams.get('page_size') || 50,
        now,
      });
      return jsonResponse({ orders });
    }

    const adminOrderMatch = path.match(/^\/api\/admin\/orders\/([^/]+)$/);
    if (adminOrderMatch && method === 'PATCH') {
      const authErr = requireAuth(session, request, { requireCsrf: true, roles: ['admin'] });
      if (authErr) return authErr;
      const body = await readJsonBody(request, 16 * 1024);
      const res = await updateOrderAdmin(db, {
        orderId: decodeURIComponent(adminOrderMatch[1]),
        status: body.status,
        issueStatus: body.issue_status,
        adminNote: body.admin_note,
        now,
      });
      if (!res.ok) return jsonResponse({ error: res.error }, res.status || 400);
      await writeAuditLog(db, {
        actorId: session.user.id,
        actorRole: 'admin',
        action: 'admin_order_updated',
        targetType: 'order',
        targetId: res.id,
        meta: { status: res.status, issue_status: res.issue_status },
        ipHash,
        now,
      });
      return jsonResponse(res);
    }

    if (path === '/api/admin/payments' && method === 'GET') {
      const authErr = requireAuth(session, request, { requireCsrf: false, roles: ['admin'] });
      if (authErr) return authErr;
      return jsonResponse({ payments: await listRecentPayments(db, url.searchParams.get('limit') || 50) });
    }

    if (path === '/api/admin/coupons' && method === 'GET') {
      const authErr = requireAuth(session, request, { requireCsrf: false, roles: ['admin'] });
      if (authErr) return authErr;
      return jsonResponse({ coupons: await listCoupons(db) });
    }

    if (path === '/api/admin/coupons' && method === 'POST') {
      const authErr = requireAuth(session, request, { requireCsrf: true, roles: ['admin'] });
      if (authErr) return authErr;
      const body = await readJsonBody(request, 16 * 1024);
      const coupon = await createCoupon(db, { data: body, actorId: session.user.id, now });
      return jsonResponse({ coupon }, 201);
    }

    const adminCouponMatch = path.match(/^\/api\/admin\/coupons\/([^/]+)$/);
    if (adminCouponMatch && method === 'PATCH') {
      const authErr = requireAuth(session, request, { requireCsrf: true, roles: ['admin'] });
      if (authErr) return authErr;
      const body = await readJsonBody(request, 8 * 1024);
      const coupon = await toggleCoupon(db, {
        id: decodeURIComponent(adminCouponMatch[1]),
        isActive: Boolean(body.is_active),
      });
      if (!coupon) return jsonResponse({ error: 'coupon_not_found' }, 404);
      return jsonResponse({ coupon });
    }

    if (path === '/api/admin/users' && method === 'GET') {
      const authErr = requireAuth(session, request, { requireCsrf: false, roles: ['admin'] });
      if (authErr) return authErr;
      const users = await listUsersAdmin(db, {
        role: url.searchParams.get('role') || '',
        q: url.searchParams.get('q') || '',
      });
      return jsonResponse({ users });
    }

    const adminUserMatch = path.match(/^\/api\/admin\/users\/([^/]+)$/);
    if (adminUserMatch && method === 'PATCH') {
      const authErr = requireAuth(session, request, { requireCsrf: true, roles: ['admin'] });
      if (authErr) return authErr;
      const targetId = decodeURIComponent(adminUserMatch[1]);
      const body = await readJsonBody(request, 8 * 1024);
      if (targetId === session.user.id && (body.role !== undefined && body.role !== 'admin' || body.is_active === false)) {
        return jsonResponse({ error: 'cannot_demote_self' }, 400);
      }
      const user = await updateUserRoleAdmin(db, {
        userId: targetId,
        role: body.role,
        isActive: body.is_active,
        now,
      });
      if (!user) return jsonResponse({ error: 'user_not_found' }, 404);
      await writeAuditLog(db, {
        actorId: session.user.id,
        actorRole: 'admin',
        action: 'user_role_updated',
        targetType: 'user',
        targetId,
        meta: { role: user.role, is_active: user.is_active },
        ipHash,
        now,
      });
      return jsonResponse({ user });
    }

    if (path === '/api/admin/settings' && method === 'GET') {
      const authErr = requireAuth(session, request, { requireCsrf: false, roles: ['admin'] });
      if (authErr) return authErr;
      return jsonResponse({ settings: await getSettings(db, env) });
    }

    if (path === '/api/admin/settings' && method === 'PUT') {
      const authErr = requireAuth(session, request, { requireCsrf: true, roles: ['admin'] });
      if (authErr) return authErr;
      const body = await readJsonBody(request, 16 * 1024);
      const settings = await updateSettings(db, { entries: body, actorId: session.user.id, now });
      await writeAuditLog(db, {
        actorId: session.user.id,
        actorRole: 'admin',
        action: 'settings_updated',
        targetType: 'settings',
        ipHash,
        now,
      });
      return jsonResponse({ settings });
    }

    return jsonResponse({ error: 'not_found' }, 404);
  } catch (err) {
    if (err && typeof err === 'object' && typeof err.status === 'number') {
      return jsonResponse({ error: err.error || 'request_error' }, err.status);
    }
    const msg = String(err?.message || 'internal_error');
    if (msg.toLowerCase().includes('unique')) {
      return jsonResponse({ error: 'duplicate_record' }, 409);
    }
    if (
      msg.includes('must be') ||
      msg.includes('Invalid') ||
      msg.includes('require') ||
      msg.includes('cannot exceed')
    ) {
      return jsonResponse({ error: msg }, 400);
    }
    return jsonResponse({ error: 'internal_server_error' }, 500);
  }
}
