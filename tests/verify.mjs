// End-to-end functional + security verification suite (0 npm deps, Node >= 22.5 with node:sqlite)
// External https:// image URLs only (NO R2). Run: node tests/verify.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import worker from '../src/index.js';
import {
  decryptCredentials,
  encryptCredentials,
  hashPassword,
  isSafeExternalImageUrl,
  verifyPassword,
} from '../src/security.js';
import { RESERVATION_TTL_MS, releaseExpiredOrders } from '../src/storage.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');

// --- Minimal Cloudflare D1 adapter backed by Node built-in node:sqlite ---
async function createMockD1() {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch {
    throw new Error('Node >= 22.5 with built-in node:sqlite is required to run tests/verify.mjs');
  }
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON;');
  const schemaSql = await fs.readFile(path.join(PROJECT_ROOT, 'schema.sql'), 'utf8');
  sqlite.exec(schemaSql);

  function wrapStatement(sql, bound = []) {
    return {
      _sql: sql,
      _bound: bound,
      bind(...args) {
        return wrapStatement(sql, args);
      },
      async first(colName) {
        const stmt = sqlite.prepare(sql);
        const row = stmt.get(...bound);
        if (!row) return null;
        return colName ? row[colName] ?? null : { ...row };
      },
      async all() {
        const stmt = sqlite.prepare(sql);
        const rows = stmt.all(...bound).map((r) => ({ ...r }));
        return { success: true, results: rows };
      },
      _runSync() {
        const stmt = sqlite.prepare(sql);
        const info = stmt.run(...bound);
        return {
          success: true,
          meta: {
            changes: Number(info.changes || 0),
            last_row_id: Number(info.lastInsertRowid || 0),
          },
        };
      },
      async run() {
        return this._runSync();
      },
    };
  }

  return {
    prepare(sql) {
      return wrapStatement(sql);
    },
    async batch(statements) {
      sqlite.exec('BEGIN');
      try {
        const out = [];
        for (const st of statements) {
          out.push(st._runSync());
        }
        sqlite.exec('COMMIT');
        return out;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    },
    async exec(sql) {
      sqlite.exec(sql);
    },
  };
}

// --- Test Harness ---
let fakeNow = Date.UTC(2026, 11, 29, 12, 0, 0);
const telegramCalls = [];

async function mockFetch(url, init = {}) {
  const s = String(url);
  if (s.includes('api.telegram.org')) {
    telegramCalls.push({ url: s, body: JSON.parse(init.body || '{}') });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }
  if (s.includes('challenges.cloudflare.com/turnstile')) {
    const ok = String(init.body || '').includes('good-turnstile-token');
    return new Response(JSON.stringify({ success: ok }), { status: 200 });
  }
  // Server must NEVER fetch external image URLs (prevents SSRF)
  throw new Error(`Unexpected external fetch (possible SSRF): ${s}`);
}

const db = await createMockD1();
const env = {
  DB: db,
  SHOP_NAME: 'Dodo FF Test',
  CRED_ENC_KEY: 'super-secret-master-key-for-aes-256-gcm-tests',
  SEPAY_WEBHOOK_SECRET: 'sepay-webhook-secret-token-12345',
  SEPAY_BANK_CODE: 'MBBank',
  SEPAY_ACCOUNT_NUMBER: '0123456789',
  SEPAY_ACCOUNT_NAME: 'NGUYEN VAN DODO',
  ADMIN_EMAIL: 'admin@ffshop.test',
  ADMIN_PASSWORD: 'AdminPassword123!',
  TELEGRAM_BOT_TOKEN: '123456:fake-bot-token',
  TELEGRAM_CHAT_ID: '-100999888',
  __now: () => fakeNow,
  __fetch: mockFetch,
};

function makeReq(pathUrl, { method = 'GET', json, body, headers = {}, cookie = '', csrf = '', origin = 'https://ff-shop.workers.dev' } = {}) {
  const h = new Headers(headers);
  if (cookie) h.set('Cookie', cookie);
  if (csrf) h.set('X-CSRF-Token', csrf);
  if (method !== 'GET' && method !== 'HEAD' && origin) h.set('Origin', origin);
  let reqBody = body;
  if (json !== undefined) {
    h.set('Content-Type', 'application/json');
    reqBody = JSON.stringify(json);
  }
  return new Request(`https://ff-shop.workers.dev${pathUrl}`, { method, headers: h, body: reqBody });
}

async function call(pathUrl, opts = {}) {
  const res = await worker.fetch(makeReq(pathUrl, opts), env, null);
  const ct = res.headers.get('Content-Type') || '';
  const data = ct.includes('application/json') ? await res.json() : await res.text();
  const setCookie = res.headers.get('Set-Cookie') || '';
  const cookiePair = setCookie ? setCookie.split(';')[0] : '';
  return { status: res.status, headers: res.headers, data, setCookie, cookiePair };
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`PASS  ${name}`);
}

// =========================================================================
// TEST SUITE
// =========================================================================

await test('1. Crypto & external image_url validator (https only, blocks XSS/private/internal/SSRF)', async () => {
  const h = await hashPassword('MyPass12345');
  assert.equal(await verifyPassword('MyPass12345', h), true);
  assert.equal(await verifyPassword('WrongPass99', h), false);

  const enc = await encryptCredentials({ username: 'u1', password: 'p1', recovery: 'r1', login_type: 'Garena' }, env.CRED_ENC_KEY);
  assert.ok(!enc.includes('p1'));
  const dec = await decryptCredentials(enc, env.CRED_ENC_KEY);
  assert.equal(dec.password, 'p1');
  await assert.rejects(() => decryptCredentials(enc.slice(0, -2) + 'AA', env.CRED_ENC_KEY));

  // Valid external https image URLs
  assert.equal(isSafeExternalImageUrl('https://i.imgur.com/ffacc01.png'), true);
  assert.equal(isSafeExternalImageUrl('https://cdn.example.com/path/img_1.webp?w=800'), true);

  // Blocked schemes, private/internal hosts, XSS quotes, length limit
  const invalidUrls = [
    'http://i.imgur.com/ffacc01.png',
    'javascript:alert(1)',
    'data:image/png;base64,iVBORw0KGgo=',
    'file:///etc/passwd',
    'https://localhost/acc.png',
    'https://127.0.0.1/acc.png',
    'https://169.254.169.254/latest/meta-data',
    'https://10.0.0.5/internal.png',
    'https://192.168.1.10/router.png',
    'https://172.16.0.1/private.png',
    'https://[::1]/loopback.png',
    'https://metadata.internal/a.png',
    'https://intranet/a.png',
    'https://user:pass@cdn.example.com/a.png',
    'https://cdn.example.com/a.png" onerror="alert(1)',
    'https://cdn.example.com/' + 'a'.repeat(1005) + '.png',
  ];
  for (const bad of invalidUrls) {
    assert.equal(isSafeExternalImageUrl(bad), false, `Expected rejected URL: ${bad}`);
  }
});

let adminAuth;
await test('2. Admin bootstrap via env + auto-disable once admin exists', async () => {
  const loginRes = await call('/api/auth/login', {
    method: 'POST',
    json: { email: env.ADMIN_EMAIL, password: env.ADMIN_PASSWORD },
  });
  assert.equal(loginRes.status, 200);
  assert.equal(loginRes.data.user.role, 'admin');
  assert.ok(loginRes.setCookie.includes('HttpOnly'));
  assert.ok(loginRes.setCookie.includes('SameSite=Lax'));
  adminAuth = { cookie: loginRes.cookiePair, csrf: loginRes.data.csrf_token, user: loginRes.data.user };

  const dup = await call('/api/auth/register', {
    method: 'POST',
    json: { email: env.ADMIN_EMAIL, password: 'OtherPassword123!' },
  });
  assert.equal(dup.status, 409);
});

let buyer1, buyer2, ctvAuth;
await test('3. Email registration ignores client role escalation + CSRF & Origin protection', async () => {
  const r1 = await call('/api/auth/register', {
    method: 'POST',
    json: { email: 'buyer1@test.com', password: 'Password123!', role: 'admin' },
  });
  assert.equal(r1.status, 201);
  assert.equal(r1.data.user.role, 'customer');
  buyer1 = { cookie: r1.cookiePair, csrf: r1.data.csrf_token, user: r1.data.user };

  const r2 = await call('/api/auth/register', {
    method: 'POST',
    json: { email: 'buyer2@test.com', password: 'Password123!' },
  });
  assert.equal(r2.status, 201);
  buyer2 = { cookie: r2.cookiePair, csrf: r2.data.csrf_token, user: r2.data.user };

  const rCtv = await call('/api/auth/register', {
    method: 'POST',
    json: { email: 'ctv@test.com', password: 'Password123!' },
  });
  assert.equal(rCtv.status, 201);
  ctvAuth = { cookie: rCtv.cookiePair, csrf: rCtv.data.csrf_token, user: rCtv.data.user };

  assert.equal((await call('/api/orders', { method: 'POST', cookie: buyer1.cookie, json: { account_id: 'x' } })).status, 403);
  assert.equal(
    (await call('/api/orders', {
      method: 'POST',
      cookie: buyer1.cookie,
      csrf: buyer1.csrf,
      origin: 'https://evil.attacker',
      json: { account_id: 'x' },
    })).status,
    403
  );

  const prom = await call(`/api/admin/users/${ctvAuth.user.id}`, {
    method: 'PATCH',
    cookie: adminAuth.cookie,
    csrf: adminAuth.csrf,
    json: { role: 'ctv' },
  });
  assert.equal(prom.status, 200);
  assert.equal(prom.data.user.role, 'ctv');
});

let acc1, acc2;
await test('4. RBAC + external image_url create/edit validation (R2 upload removed)', async () => {
  // R2 upload endpoint no longer exists
  const noR2 = await call('/api/manage/upload-image', {
    method: 'POST',
    cookie: ctvAuth.cookie,
    csrf: ctvAuth.csrf,
    body: new Uint8Array([1, 2, 3]),
  });
  assert.equal(noR2.status, 404);

  // Missing image_url -> 400
  const missingImg = await call('/api/manage/accounts', {
    method: 'POST',
    cookie: ctvAuth.cookie,
    csrf: ctvAuth.csrf,
    json: {
      title: 'Acc Missing Img',
      price_vnd: 100000,
      login_type: 'Garena',
      credentials: { username: 'u', password: 'p' },
    },
  });
  assert.equal(missingImg.status, 400);

  // Invalid image_url (XSS, http, private host) -> 400
  for (const badUrl of ['javascript:alert(1)', 'http://cdn.example.com/a.png', 'https://127.0.0.1/a.png', 'https://cdn.example.com/a.png" onclick="alert(1)']) {
    const badAcc = await call('/api/manage/accounts', {
      method: 'POST',
      cookie: ctvAuth.cookie,
      csrf: ctvAuth.csrf,
      json: {
        title: 'Acc Bad Img',
        price_vnd: 100000,
        login_type: 'Garena',
        image_url: badUrl,
        credentials: { username: 'u', password: 'p' },
      },
    });
    assert.equal(badAcc.status, 400, `Expected 400 for bad image_url ${badUrl}`);
  }

  // CTV adds account 1 with valid main + extra https URLs
  const created1 = await call('/api/manage/accounts', {
    method: 'POST',
    cookie: ctvAuth.cookie,
    csrf: ctvAuth.csrf,
    json: {
      title: 'Acc FF VIP MP40 Mang Xa',
      price_vnd: 100000,
      rank_name: 'Huyen Thoai',
      level: 68,
      skin_count: 140,
      gun_skins: 'MP40 Mang Xa, AK Rong Xanh',
      login_type: 'Garena',
      image_url: 'https://i.imgur.com/ffvip01.png',
      images: ['https://i.imgur.com/ffvip02.png'],
      credentials: { username: 'garena_vip_01', password: 'SecretAccPassword!', recovery: 'rec01@mail.com' },
    },
  });
  assert.equal(created1.status, 201);
  acc1 = created1.data.account;
  assert.equal(acc1.image_url, 'https://i.imgur.com/ffvip01.png');
  assert.deepEqual(acc1.images, ['https://i.imgur.com/ffvip01.png', 'https://i.imgur.com/ffvip02.png']);
  assert.equal(acc1.credentials, undefined);

  // CTV edits own available account image_url (valid accepted, bad rejected)
  const badPatch = await call(`/api/manage/accounts/${acc1.id}`, {
    method: 'PATCH',
    cookie: ctvAuth.cookie,
    csrf: ctvAuth.csrf,
    json: { image_url: 'data:image/svg+xml,<svg onload=alert(1)>' },
  });
  assert.equal(badPatch.status, 400);

  const okPatch = await call(`/api/manage/accounts/${acc1.id}`, {
    method: 'PATCH',
    cookie: ctvAuth.cookie,
    csrf: ctvAuth.csrf,
    json: { image_url: 'https://i.imgur.com/ffvip01-new.png', images: ['https://i.imgur.com/ffvip02.png'] },
  });
  assert.equal(okPatch.status, 200);
  assert.equal(okPatch.data.account.image_url, 'https://i.imgur.com/ffvip01-new.png');

  // CTV can read credentials of own AVAILABLE account
  const ctvOwn = await call(`/api/manage/accounts/${acc1.id}`, { cookie: ctvAuth.cookie });
  assert.equal(ctvOwn.status, 200);
  assert.equal(ctvOwn.data.account.credentials.password, 'SecretAccPassword!');

  // Admin adds account 2
  const created2 = await call('/api/manage/accounts', {
    method: 'POST',
    cookie: adminAuth.cookie,
    csrf: adminAuth.csrf,
    json: {
      title: 'Acc FF Gia Re Leo Rank',
      price_vnd: 50000,
      login_type: 'Facebook',
      image_url: 'https://i.imgur.com/ffcheap02.jpg',
      credentials: { username: 'fb_acc_02', password: 'FbSecretPass!', recovery: '2fa-code-99' },
    },
  });
  assert.equal(created2.status, 201);
  acc2 = created2.data.account;

  // CTV blocked from ALL admin endpoints & admin's account
  assert.equal((await call('/api/admin/stats', { cookie: ctvAuth.cookie })).status, 403);
  assert.equal((await call('/api/admin/orders', { cookie: ctvAuth.cookie })).status, 403);
  assert.equal((await call('/api/admin/payments', { cookie: ctvAuth.cookie })).status, 403);
  assert.equal((await call('/api/admin/coupons', { cookie: ctvAuth.cookie })).status, 403);
  assert.equal((await call('/api/admin/settings', { cookie: ctvAuth.cookie })).status, 403);
  assert.equal((await call(`/api/manage/accounts/${acc2.id}`, { cookie: ctvAuth.cookie })).status, 403);
});

await test('5. Public catalog (no login) never leaks credentials + SQLi safe search', async () => {
  const pub = await call('/api/accounts?login_type=Garena&q=MP40');
  assert.equal(pub.status, 200);
  assert.equal(pub.data.items.length, 1);
  assert.equal(pub.data.items[0].image_url, 'https://i.imgur.com/ffvip01-new.png');
  const rawStr = JSON.stringify(pub.data);
  assert.ok(!rawStr.includes('SecretAccPassword'));
  assert.ok(!rawStr.includes('credentials_enc'));

  const detail = await call(`/api/accounts/${acc1.code}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.data.account.credentials, undefined);

  const sqli = await call("/api/accounts?q=' OR 1=1 --");
  assert.equal(sqli.status, 200);
  assert.equal(sqli.data.items.length, 0);

  const guestBuy = await call('/api/orders', { method: 'POST', json: { account_id: acc1.id } });
  assert.equal(guestBuy.status, 401);

  // Public /api/config must NEVER leak secrets and /api/stats/public returns exact counts
  const cfg = await call('/api/config');
  assert.equal(cfg.status, 200);
  const cfgRaw = JSON.stringify(cfg.data);
  assert.ok(!cfgRaw.includes(env.CRED_ENC_KEY));
  assert.ok(!cfgRaw.includes(env.SEPAY_WEBHOOK_SECRET));
  assert.ok(!cfgRaw.includes(env.ADMIN_PASSWORD));
  assert.ok(!cfgRaw.includes(env.TELEGRAM_BOT_TOKEN));
  const pubStats = await call('/api/stats/public');
  assert.equal(pubStats.status, 200);
  assert.ok(pubStats.data.available_count >= 2);
});

await test('6. CSV bulk import with image_url rejects bad URLs, extra columns & unterminated quotes', async () => {
  const csv = [
    'username,password,recovery,login_type,price_vnd,title,image_url,rank_name,level,skin_count,gun_skins',
    'csv_u1,csv_p1,csv_r1@mail.com,Google,80000,Acc CSV Google 1,https://i.imgur.com/csv1.png,Kim Cuong,55,60,SCAR Titan',
    'csv_bad_login,pass2,,TikTok,90000,Bad Login,https://i.imgur.com/csv2.png,Bac,10,5,None',
    'csv_bad_url,pass3,,VK,90000,Bad Image URL,javascript:alert(1),Bac,10,5,None',
    'csv_private_url,pass4,,VK,90000,Private Host URL,https://192.168.1.1/a.png,Bac,10,5,None',
    'csv_extra,pass5,,VK,90000,Extra Col,https://i.imgur.com/csv5.png,Bac,10,5,None,UNEXPECTED_EXTRA',
    'csv_u2,csv_p2,,VK,120000,Acc CSV VK 2,https://i.imgur.com/csv3.webp,Huyen Thoai,70,95,M1887',
  ].join('\n');

  const imp = await call('/api/manage/accounts/import-csv', {
    method: 'POST',
    cookie: ctvAuth.cookie,
    csrf: ctvAuth.csrf,
    json: { csv },
  });
  assert.equal(imp.status, 200);
  assert.equal(imp.data.insertedCount, 2);
  assert.equal(imp.data.errors.length, 4);

  // Unterminated quoted field must fail cleanly instead of shifting credentials
  const brokenQuote = 'username,password,login_type,price_vnd,title,image_url\n"u_broken,pass,Garena,90000,Broken,https://i.imgur.com/b.jpg';
  const impBad = await call('/api/manage/accounts/import-csv', {
    method: 'POST',
    cookie: ctvAuth.cookie,
    csrf: ctvAuth.csrf,
    json: { csv: brokenQuote },
  });
  assert.equal(impBad.status, 200);
  assert.equal(impBad.data.insertedCount, 0);
  assert.ok(impBad.data.errors.some((e) => e.reason.includes('Unterminated quoted')));
});

let paidOrder;
await test('7. Coupon + concurrent double-buy race condition (only 1 buyer locks acc) + IDOR', async () => {
  const cRes = await call('/api/admin/coupons', {
    method: 'POST',
    cookie: adminAuth.cookie,
    csrf: adminAuth.csrf,
    json: { code: 'GIAM20K', discount_type: 'fixed', discount_value: 20000, min_order_vnd: 50000, usage_limit: 1 },
  });
  assert.equal(cRes.status, 201);

  const [b1Res, b2Res] = await Promise.all([
    call('/api/orders', {
      method: 'POST',
      cookie: buyer1.cookie,
      csrf: buyer1.csrf,
      json: { account_id: acc1.id, coupon_code: 'GIAM20K' },
    }),
    call('/api/orders', {
      method: 'POST',
      cookie: buyer2.cookie,
      csrf: buyer2.csrf,
      json: { account_id: acc1.id },
    }),
  ]);

  const statuses = [b1Res.status, b2Res.status].sort((a, b) => a - b);
  assert.deepEqual(statuses, [201, 409]);

  const winner = b1Res.status === 201 ? { res: b1Res, auth: buyer1 } : { res: b2Res, auth: buyer2 };
  const loser = b1Res.status === 201 ? buyer2 : buyer1;
  paidOrder = winner.res.data.order;

  if (winner.auth === buyer1) {
    assert.equal(paidOrder.amount_vnd, 80000);
    assert.equal(paidOrder.discount_vnd, 20000);
  }
  assert.ok(winner.res.data.payment.qr_url.includes('qr.sepay.vn/img'));

  const prePay = await call(`/api/orders/${paidOrder.id}`, { cookie: winner.auth.cookie });
  assert.equal(prePay.status, 200);
  assert.equal(prePay.data.order.credentials, null);

  assert.equal((await call(`/api/orders/${paidOrder.id}`, { cookie: loser.cookie })).status, 403);
  assert.equal((await call(`/api/orders/${paidOrder.id}`, { cookie: ctvAuth.cookie })).status, 403);

  paidOrder._buyerAuth = winner.auth;
});

await test('8. SePay webhook: auth check, tampered amount rejection, auto-delivery, idempotency, Telegram & post-sale CTV lock', async () => {
  const badAuth = await call('/api/webhooks/sepay', {
    method: 'POST',
    headers: { Authorization: 'Apikey wrong-key' },
    json: { id: 1001, transferAmount: paidOrder.amount_vnd, content: paidOrder.order_code },
  });
  assert.equal(badAuth.status, 401);

  const tampered = await call('/api/webhooks/sepay', {
    method: 'POST',
    headers: { Authorization: `Apikey ${env.SEPAY_WEBHOOK_SECRET}` },
    json: {
      id: 1002,
      transferType: 'in',
      transferAmount: 1000,
      accountNumber: env.SEPAY_ACCOUNT_NUMBER,
      content: `CK ${paidOrder.order_code}`,
    },
  });
  assert.equal(tampered.status, 200);
  assert.equal(tampered.data.matched, false);
  assert.equal(tampered.data.paymentStatus, 'amount_mismatch');
  assert.equal((await call(`/api/orders/${paidOrder.id}`, { cookie: paidOrder._buyerAuth.cookie })).data.order.credentials, null);

  // Reject NaN / negative / zero / fractional / unsafe-integer / oversized transferAmount at parser boundary (400)
  for (const badAmt of ['NaN', -50000, 0, 12.5, 1e30, Number.MAX_SAFE_INTEGER + 1, 500_000_001]) {
    const badRes = await call('/api/webhooks/sepay', {
      method: 'POST',
      headers: { Authorization: `Apikey ${env.SEPAY_WEBHOOK_SECRET}` },
      json: {
        id: `bad-${badAmt}`,
        transferType: 'in',
        transferAmount: badAmt,
        accountNumber: env.SEPAY_ACCOUNT_NUMBER,
        content: paidOrder.order_code,
      },
    });
    assert.equal(badRes.status, 400, `Expected 400 for transferAmount=${badAmt}`);
  }

  // Missing or mismatched accountNumber must reject (400) when SEPAY_ACCOUNT_NUMBER is configured
  const missingAcc = await call('/api/webhooks/sepay', {
    method: 'POST',
    headers: { Authorization: `Apikey ${env.SEPAY_WEBHOOK_SECRET}` },
    json: {
      id: 'missing-acc-1',
      transferType: 'in',
      transferAmount: paidOrder.amount_vnd,
      content: `CK ${paidOrder.order_code}`,
    },
  });
  assert.equal(missingAcc.status, 400);
  assert.equal(missingAcc.data.error, 'missing_account_number');

  const wrongAcc = await call('/api/webhooks/sepay', {
    method: 'POST',
    headers: { Authorization: `Apikey ${env.SEPAY_WEBHOOK_SECRET}` },
    json: {
      id: 'wrong-acc-1',
      transferType: 'in',
      transferAmount: paidOrder.amount_vnd,
      accountNumber: '9999999999',
      content: `CK ${paidOrder.order_code}`,
    },
  });
  assert.equal(wrongAcc.status, 400);
  assert.equal(wrongAcc.data.error, 'account_number_mismatch');

  // Two distinct tx IDs racing to pay the same order: ONLY ONE may match (atomic batch + partial unique index)
  const prevTgCount = telegramCalls.length;
  const [payA, payB] = await Promise.all([
    call('/api/webhooks/sepay', {
      method: 'POST',
      headers: { Authorization: `Apikey ${env.SEPAY_WEBHOOK_SECRET}` },
      json: {
        id: 1003,
        transferType: 'in',
        transferAmount: paidOrder.amount_vnd,
        gateway: 'MBBank',
        accountNumber: env.SEPAY_ACCOUNT_NUMBER,
        content: `SEVQR${paidOrder.order_code}GD123`,
      },
    }),
    call('/api/webhooks/sepay', {
      method: 'POST',
      headers: { Authorization: `Apikey ${env.SEPAY_WEBHOOK_SECRET}` },
      json: {
        id: 1004,
        transferType: 'in',
        transferAmount: paidOrder.amount_vnd,
        gateway: 'MBBank',
        accountNumber: env.SEPAY_ACCOUNT_NUMBER,
        content: `SEVQR${paidOrder.order_code}GD124`,
      },
    }),
  ]);
  assert.equal(payA.status, 200);
  assert.equal(payB.status, 200);
  assert.equal([payA.data.matched, payB.data.matched].filter(Boolean).length, 1);
  assert.equal(telegramCalls.length, prevTgCount + 1);
  assert.ok(telegramCalls[telegramCalls.length - 1].body.text.includes(paidOrder.order_code));

  const dupPay = await call('/api/webhooks/sepay', {
    method: 'POST',
    headers: { Authorization: `Apikey ${env.SEPAY_WEBHOOK_SECRET}` },
    json: {
      id: 1003,
      transferType: 'in',
      transferAmount: paidOrder.amount_vnd,
      accountNumber: env.SEPAY_ACCOUNT_NUMBER,
      content: `SEVQR${paidOrder.order_code}GD123`,
    },
  });
  assert.equal(dupPay.status, 200);
  assert.equal(dupPay.data.duplicate, true);
  assert.equal(telegramCalls.length, prevTgCount + 1);

  const delivered = await call(`/api/orders/${paidOrder.id}`, { cookie: paidOrder._buyerAuth.cookie });
  assert.equal(delivered.status, 200);
  assert.equal(delivered.data.order.status, 'paid');
  assert.equal(delivered.data.order.credentials.username, 'garena_vip_01');
  assert.equal(delivered.data.order.credentials.password, 'SecretAccPassword!');

  const ctvSold = await call(`/api/manage/accounts/${acc1.id}`, { cookie: ctvAuth.cookie });
  assert.equal(ctvSold.status, 200);
  assert.equal(ctvSold.data.account.status, 'sold');
  assert.equal(ctvSold.data.account.credentials, null);
});

await test('9. 10-minute reservation expiration automatically releases stock', async () => {
  const ordRes = await call('/api/orders', {
    method: 'POST',
    cookie: buyer2.cookie,
    csrf: buyer2.csrf,
    json: { account_id: acc2.id },
  });
  assert.equal(ordRes.status, 201);

  const blocked = await call('/api/orders', {
    method: 'POST',
    cookie: buyer1.cookie,
    csrf: buyer1.csrf,
    json: { account_id: acc2.id },
  });
  assert.equal(blocked.status, 409);

  fakeNow += RESERVATION_TTL_MS + 1000;
  const released = await releaseExpiredOrders(db, fakeNow);
  assert.equal(released, 1);

  const retry = await call('/api/orders', {
    method: 'POST',
    cookie: buyer1.cookie,
    csrf: buyer1.csrf,
    json: { account_id: acc2.id },
  });
  assert.equal(retry.status, 201);
  const raceOrder = retry.data.order;

  // Race: concurrent cancel vs SePay webhook must leave consistent state (never sold without delivered credentials)
  const [cancelR, payR] = await Promise.all([
    call(`/api/orders/${raceOrder.id}/cancel`, { method: 'POST', cookie: buyer1.cookie, csrf: buyer1.csrf }),
    call('/api/webhooks/sepay', {
      method: 'POST',
      headers: { Authorization: `Apikey ${env.SEPAY_WEBHOOK_SECRET}` },
      json: {
        id: 2099,
        transferType: 'in',
        transferAmount: raceOrder.amount_vnd,
        accountNumber: env.SEPAY_ACCOUNT_NUMBER,
        content: `CK ${raceOrder.order_code}`,
      },
    }),
  ]);
  const finalOrd = await call(`/api/orders/${raceOrder.id}`, { cookie: buyer1.cookie });
  const finalAcc = await call(`/api/accounts/${acc2.id}`);
  if (finalOrd.data.order.status === 'paid') {
    assert.equal(finalAcc.data.account.status, 'sold');
    assert.ok(finalOrd.data.order.credentials?.password);
  } else {
    assert.equal(finalOrd.data.order.status, 'cancelled');
    assert.equal(finalAcc.data.account.status, 'available');
    assert.equal(finalOrd.data.order.credentials, null);
  }
  assert.ok(cancelR.status === 200 || payR.data.matched === true);
});

await test('10. Issue overwrite guard, refund credential revoke + stats, CSP/XSS/tier boundaries & rate limit', async () => {
  const prevTg = telegramCalls.length;
  const rep = await call(`/api/orders/${paidOrder.id}/issue`, {
    method: 'POST',
    cookie: paidOrder._buyerAuth.cookie,
    csrf: paidOrder._buyerAuth.csrf,
    json: { note: 'Sai mat khau khi dang nhap Garena' },
  });
  assert.equal(rep.status, 200);
  assert.equal(rep.data.order.issue_status, 'reported');
  assert.equal(telegramCalls.length, prevTg + 1);

  // Repeated issue report must return 409 and NOT overwrite original note
  const repDup = await call(`/api/orders/${paidOrder.id}/issue`, {
    method: 'POST',
    cookie: paidOrder._buyerAuth.cookie,
    csrf: paidOrder._buyerAuth.csrf,
    json: { note: 'Ghi de bao loi cu' },
  });
  assert.equal(repDup.status, 409);
  const checkNote = await call(`/api/orders/${paidOrder.id}`, { cookie: paidOrder._buyerAuth.cookie });
  assert.equal(checkNote.data.order.issue_note, 'Sai mat khau khi dang nhap Garena');

  const refund = await call(`/api/admin/orders/${paidOrder.id}`, {
    method: 'PATCH',
    cookie: adminAuth.cookie,
    csrf: adminAuth.csrf,
    json: { status: 'refunded', issue_status: 'resolved', admin_note: 'Da hoan tien tay' },
  });
  assert.equal(refund.status, 200);
  assert.equal(refund.data.status, 'refunded');

  // Refund must revoke buyer credentials and show up in admin refund stats
  const afterRefund = await call(`/api/orders/${paidOrder.id}`, { cookie: paidOrder._buyerAuth.cookie });
  assert.equal(afterRefund.data.order.credentials, null);
  const adminStats = await call('/api/admin/stats', { cookie: adminAuth.cookie });
  assert.equal(adminStats.status, 200);
  assert.equal(adminStats.data.stats.refunded_orders, 1);
  assert.equal(adminStats.data.stats.refunded_vnd, paidOrder.amount_vnd);

  // Verify non-overlapping price tier bounds & honest recent-sales heading in served UI
  const uiCheck = await call('/');
  assert.ok(uiCheck.data.includes("'99999'"));
  assert.ok(uiCheck.data.includes("'299999'"));
  assert.ok(uiCheck.data.includes("'499999'"));
  assert.ok(uiCheck.data.includes('GIAO DỊCH MỚI NHẤT'));

  const badUrl = await call('/api/admin/settings', {
    method: 'PUT',
    cookie: adminAuth.cookie,
    csrf: adminAuth.csrf,
    json: { support_zalo: 'javascript:alert(1)' },
  });
  assert.equal(badUrl.status, 400);

  const xssSet = await call('/api/admin/settings', {
    method: 'PUT',
    cookie: adminAuth.cookie,
    csrf: adminAuth.csrf,
    json: { shop_name: '<script>alert("xss")</script>Shop' },
  });
  assert.equal(xssSet.status, 200);
  const page = await call('/');
  assert.equal(page.status, 200);
  assert.ok((page.headers.get('Content-Security-Policy') || '').includes("img-src 'self' data: https:"));
  assert.ok(!page.data.includes('<script>alert("xss")</script>'));
  assert.ok(page.data.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'));

  // Regression guard: parse every inline <script> block in served HTML to catch newline/escape SyntaxErrors
  const inlineScripts = [...page.data.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.ok(inlineScripts.length >= 1, 'Expected at least 1 inline script');
  for (const code of inlineScripts) {
    new Function(code);
  }
  // Verify shoptranbinh.vn UI elements present & no floating overlay covering content
  assert.ok(page.data.includes('id="navRegister"'));
  assert.ok(page.data.includes('id="themeToggle"'));
  assert.ok(page.data.includes('id="topBuyersBody"'));
  assert.ok(page.data.includes('id="flashSaleTrack"'));
  assert.ok(page.data.includes('data-tier="under100"'));
  assert.ok(page.data.includes('data-tier="over500"'));
  assert.ok(page.data.includes('class="mobileNav"'));
  assert.ok(!page.data.includes('supportFloat'));

  let hit429 = false;
  for (let i = 0; i < 16; i++) {
    const r = await call('/api/auth/login', {
      method: 'POST',
      headers: { 'CF-Connecting-IP': '203.0.113.55' },
      json: { email: 'victim@test.com', password: 'WrongPassword123!' },
    });
    if (r.status === 429) {
      hit429 = true;
      break;
    }
  }
  assert.equal(hit429, true);
});

console.log(`\nALL ${passed} TESTS PASSED.`);
