// Pure ESM CSV / pipe-delimited account stock parser (0 deps)
// Supports standard CSV/TSV with header (including image_url) OR quick pipe format:
//   username|password|recovery|login_type|price_vnd|title|image_url|rank_name|level|skin_count|gun_skins

import { isSafeExternalImageUrl } from './security.js';
import { normalizeLoginType } from './storage.js';

export const MAX_CSV_ROWS = 500;

const HEADER_ALIASES = {
  code: 'code',
  ma_nick: 'code',
  ma_acc: 'code',
  title: 'title',
  tieu_de: 'title',
  ten: 'title',
  price: 'price_vnd',
  price_vnd: 'price_vnd',
  gia: 'price_vnd',
  original_price: 'original_price_vnd',
  original_price_vnd: 'original_price_vnd',
  gia_goc: 'original_price_vnd',
  rank: 'rank_name',
  rank_name: 'rank_name',
  level: 'level',
  cap: 'level',
  skin_count: 'skin_count',
  skins: 'skin_count',
  so_skin: 'skin_count',
  gun_skins: 'gun_skins',
  skin_sung: 'gun_skins',
  characters: 'characters',
  nhan_vat: 'characters',
  login_type: 'login_type',
  login: 'login_type',
  loai_login: 'login_type',
  username: 'username',
  user: 'username',
  tai_khoan: 'username',
  account: 'username',
  password: 'password',
  pass: 'password',
  mat_khau: 'password',
  recovery: 'recovery',
  '2fa': 'recovery',
  email_khoi_phuc: 'recovery',
  recovery_email: 'recovery',
  credentials: 'credentials',
  acc: 'credentials',
  description: 'description',
  mo_ta: 'description',
  image_url: 'image_url',
  link_anh: 'image_url',
  anh_url: 'image_url',
  hinh_anh: 'image_url',
  images: 'images',
  anh: 'images',
};

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function detectDelimiter(headerLine) {
  const counts = {
    ',': (headerLine.match(/,/g) || []).length,
    ';': (headerLine.match(/;/g) || []).length,
    '\t': (headerLine.match(/\t/g) || []).length,
    '|': (headerLine.match(/\|/g) || []).length,
  };
  let best = ',';
  let max = -1;
  for (const [sep, cnt] of Object.entries(counts)) {
    if (cnt > max) {
      max = cnt;
      best = sep;
    }
  }
  return max > 0 ? best : ',';
}

function parseDelimitedRows(text, delimiter) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let lineNum = 1;
  let rowStartLine = 1;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        if (ch === '\n') lineNum++;
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field.trim());
      field = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i++;
      row.push(field.trim());
      if (row.some((cell) => cell !== '')) {
        rows.push({ line: rowStartLine, cells: row });
      }
      row = [];
      field = '';
      lineNum++;
      rowStartLine = lineNum;
    } else if (ch === '\n') {
      row.push(field.trim());
      if (row.some((cell) => cell !== '')) {
        rows.push({ line: rowStartLine, cells: row });
      }
      row = [];
      field = '';
      lineNum++;
      rowStartLine = lineNum;
    } else {
      field += ch;
    }
  }

  if (inQuotes) {
    return { rows, unterminatedQuoteLine: rowStartLine };
  }
  if (field !== '' || row.length > 0) {
    row.push(field.trim());
    if (row.some((cell) => cell !== '')) {
      rows.push({ line: rowStartLine, cells: row });
    }
  }
  return { rows, unterminatedQuoteLine: null };
}

function normalizeHeaderKey(raw) {
  const key = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  return HEADER_ALIASES[key] || null;
}

function parseCredentialBundle(raw) {
  const parts = String(raw || '').split('|').map((s) => s.trim());
  return {
    username: parts[0] || '',
    password: parts[1] || '',
    recovery: parts[2] || '',
    login_type: parts[3] || '',
  };
}

export function parseAccountsCsv(rawText, { defaultPriceVnd = 0, defaultTitle = '', defaultImageUrl = '' } = {}) {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    return { rows: [], parseErrors: [{ line: 1, reason: 'CSV content is empty' }] };
  }

  const cleaned = stripBom(rawText.trim());
  const firstLine = cleaned.split(/\r?\n/, 1)[0] || '';
  const delimiter = detectDelimiter(firstLine);
  const { rows: parsed, unterminatedQuoteLine } = parseDelimitedRows(cleaned, delimiter);

  if (unterminatedQuoteLine !== null) {
    return { rows: [], parseErrors: [{ line: unterminatedQuoteLine, reason: 'Unterminated quoted field in CSV' }] };
  }
  if (parsed.length === 0) {
    return { rows: [], parseErrors: [{ line: 1, reason: 'No rows found' }] };
  }

  // Detect whether row 0 is a known header row
  const headerKeys = parsed[0].cells.map(normalizeHeaderKey);
  const recognizedHeaders = headerKeys.filter(Boolean).length;
  const hasHeader = recognizedHeaders >= 2;

  const dataRows = hasHeader ? parsed.slice(1) : parsed;
  const rows = [];
  const parseErrors = [];

  if (dataRows.length > MAX_CSV_ROWS) {
    parseErrors.push({ line: 1, reason: `Exceeded max ${MAX_CSV_ROWS} rows per import; truncated` });
  }

  const slice = dataRows.slice(0, MAX_CSV_ROWS);

  for (const item of slice) {
    const { line, cells } = item;
    try {
      let rec = {};
      if (hasHeader) {
        if (cells.length > headerKeys.length && cells.slice(headerKeys.length).some((c) => c !== '')) {
          throw new Error(`Extra columns beyond header (${cells.length} > ${headerKeys.length})`);
        }
        for (let i = 0; i < headerKeys.length; i++) {
          const key = headerKeys[i];
          if (key) rec[key] = cells[i] ?? '';
        }
        if (rec.credentials) {
          const bundle = parseCredentialBundle(rec.credentials);
          rec.username = rec.username || bundle.username;
          rec.password = rec.password || bundle.password;
          rec.recovery = rec.recovery || bundle.recovery;
          rec.login_type = rec.login_type || bundle.login_type;
        }
      } else {
        // Pipe/headerless format:
        // username|password|recovery|login_type|price_vnd|title|image_url|rank_name|level|skin_count|gun_skins
        if (cells.length < 4) {
          throw new Error('Headerless format requires at least 4 columns: user|pass|recovery|login_type');
        }
        rec = {
          username: cells[0] || '',
          password: cells[1] || '',
          recovery: cells[2] || '',
          login_type: cells[3] || '',
          price_vnd: cells[4] || defaultPriceVnd,
          title: cells[5] || defaultTitle,
          image_url: cells[6] || defaultImageUrl,
          rank_name: cells[7] || '',
          level: cells[8] || 1,
          skin_count: cells[9] || 0,
          gun_skins: cells[10] || '',
          characters: cells[11] || '',
          description: cells[12] || '',
        };
      }

      const loginType = normalizeLoginType(rec.login_type);
      if (!loginType) {
        throw new Error(`Invalid login_type "${rec.login_type || ''}" (expected Garena/Facebook/Google/VK)`);
      }
      if (!rec.username || !rec.password) {
        throw new Error('Missing username or password');
      }

      const price = Math.floor(Number(String(rec.price_vnd ?? defaultPriceVnd).replace(/[.,_\s]/g, '')));
      if (!Number.isFinite(price) || price < 1000) {
        throw new Error(`Invalid price "${rec.price_vnd ?? ''}"`);
      }

      const title =
        String(rec.title || defaultTitle || '').trim() ||
        `Acc Free Fire ${loginType}${rec.rank_name ? ' ' + rec.rank_name : ''}`;

      const rawImgList = [];
      if (rec.image_url) rawImgList.push(String(rec.image_url).trim());
      if (rec.images) {
        for (const part of String(rec.images).split(/[;]+/)) {
          if (part.trim()) rawImgList.push(part.trim());
        }
      }
      if (!rawImgList.length && defaultImageUrl) {
        rawImgList.push(String(defaultImageUrl).trim());
      }
      const images = [];
      for (const u of rawImgList.slice(0, 10)) {
        if (!isSafeExternalImageUrl(u)) {
          throw new Error(`Invalid image_url "${u}" (must be public https:// URL)`);
        }
        if (!images.includes(u)) images.push(u);
      }
      if (images.length === 0) {
        throw new Error('Missing valid https:// image_url');
      }

      rows.push({
        line,
        data: {
          code: rec.code || undefined,
          title,
          description: rec.description || '',
          price_vnd: price,
          original_price_vnd: rec.original_price_vnd ? Number(String(rec.original_price_vnd).replace(/[.,_\s]/g, '')) : undefined,
          rank_name: rec.rank_name || '',
          level: Number(rec.level) || 1,
          skin_count: Number(rec.skin_count) || 0,
          gun_skins: rec.gun_skins || '',
          characters: rec.characters || '',
          login_type: loginType,
          image_url: images[0],
          images,
        },
        credentials: {
          username: rec.username,
          password: rec.password,
          recovery: rec.recovery || '',
          login_type: loginType,
        },
      });
    } catch (err) {
      parseErrors.push({ line, reason: err?.message || 'Parse error' });
    }
  }

  return { rows, parseErrors };
}
