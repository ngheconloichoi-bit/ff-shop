// SePay VietQR helper, webhook payload parser & Telegram notifications (0 deps, ESM)

export function buildVietQrInfo(order, env = {}) {
  const bankCode = String(env.SEPAY_BANK_CODE || '').trim();
  const accountNumber = String(env.SEPAY_ACCOUNT_NUMBER || '').trim();
  const accountName = String(env.SEPAY_ACCOUNT_NAME || '').trim();
  const amount = Math.floor(Number(order?.amount_vnd || 0));
  const transferContent = String(order?.order_code || '').trim();
  const configured = Boolean(bankCode && accountNumber);

  const qrUrl = configured
    ? `https://qr.sepay.vn/img?acc=${encodeURIComponent(accountNumber)}&bank=${encodeURIComponent(bankCode)}&amount=${amount}&des=${encodeURIComponent(transferContent)}&template=compact`
    : '';

  return {
    configured,
    bank_code: bankCode,
    account_number: accountNumber,
    account_name: accountName,
    amount_vnd: amount,
    transfer_content: transferContent,
    qr_url: qrUrl,
  };
}

export function parseSepayWebhookPayload(body) {
  if (!body || typeof body !== 'object') {
    return { ok: false, error: 'invalid_json_payload' };
  }
  const rawId = body.id ?? body.referenceCode ?? body.transaction_id;
  const providerTxId = rawId !== undefined && rawId !== null ? String(rawId).trim() : '';
  if (!providerTxId) {
    return { ok: false, error: 'missing_transaction_id' };
  }

  const rawAmount = body.transferAmount ?? body.amount;
  const transferAmount = Number(rawAmount);
  if (
    !Number.isSafeInteger(transferAmount) ||
    transferAmount <= 0 ||
    transferAmount > 500_000_000
  ) {
    return { ok: false, error: 'invalid_transfer_amount' };
  }
  const transferType = String(body.transferType || 'in').trim().toLowerCase();
  if (transferType !== 'in' && transferType !== 'out') {
    return { ok: false, error: 'invalid_transfer_type' };
  }
  const transferContent = String(body.content ?? body.description ?? '').trim();
  const bankGateway = String(body.gateway ?? body.bank ?? '').trim();
  const accountNumber = String(body.accountNumber ?? body.account_number ?? '').trim();

  return {
    ok: true,
    data: {
      providerTxId,
      transferAmount,
      transferType,
      transferContent,
      bankGateway,
      accountNumber,
    },
  };
}

export function formatVnd(amount) {
  const num = Math.floor(Number(amount || 0));
  return `${num.toLocaleString('en-US')}d`;
}

export function formatOrderPaidTelegram(order, buyerEmail = '') {
  return [
    '[FF SHOP] DON HANG DA THANH TOAN',
    `Ma don: ${order.order_code}`,
    `Acc: ${order.account_code} - ${order.account_title}`,
    `So tien: ${formatVnd(order.amount_vnd)}`,
    buyerEmail ? `Khach: ${buyerEmail}` : '',
    'Trang thai: Da giao acc tu dong.',
  ]
    .filter(Boolean)
    .join('\n');
}

export function formatIssueReportedTelegram(order, buyerEmail = '') {
  return [
    '[FF SHOP] KHACH BAO LOI ACC',
    `Ma don: ${order.order_code}`,
    `Ma acc: ${order.account_code}`,
    `So tien: ${formatVnd(order.amount_vnd)}`,
    buyerEmail ? `Khach: ${buyerEmail}` : '',
    `Noi dung: ${order.issue_note || ''}`,
  ]
    .filter(Boolean)
    .join('\n');
}

export async function sendTelegramAlert(env, text, fetchImpl) {
  const token = String(env?.TELEGRAM_BOT_TOKEN || '').trim();
  const chatId = String(env?.TELEGRAM_CHAT_ID || '').trim();
  if (!token || !chatId) {
    return { ok: true, skipped: true };
  }
  const doFetch = fetchImpl || env?.__fetch || fetch;
  try {
    const res = await doFetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: String(text || '').slice(0, 3900),
        disable_web_page_preview: true,
      }),
    });
    return { ok: res.ok, status: res.status };
  } catch (err) {
    return { ok: false, error: err?.message || 'telegram_fetch_failed' };
  }
}
