const BSC_TX_HASH_RE = /^0x[a-fA-F0-9]{64}$/;
const BSC_ADDRESS_RE = /^0x[a-fA-F0-9]{40}$/;
const SAFE_HTTP_URL_RE = /^https?:\/\/[^\s"'<>]+$/i;
const SAFE_HTTPS_URL_RE = /^https:\/\/[^\s"'<>]+$/i;
const SAFE_IMAGE_DATA_URL_RE = /^data:image\/(?:png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/i;
const REF_ID_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function escapeTelegramHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function buildBscScanTxUrl(txHash) {
  const clean = String(txHash || '').trim();
  if (!BSC_TX_HASH_RE.test(clean)) return null;
  return `https://bscscan.com/tx/${clean}`;
}

export function maskWalletAddress(address) {
  const clean = String(address || '').trim();
  if (!clean || clean.length < 6) return null;
  if (/^0x[a-fA-F0-9]{4,}$/.test(clean)) {
    return `0x**********${clean.slice(-2)}`;
  }
  return `${clean.slice(0, 2)}**********${clean.slice(-2)}`;
}

function isInvalidProfileToken(value) {
  const s = String(value || '').trim();
  if (!s) return true;
  if (/^\d+$/.test(s)) return true;
  if (/^(anonymous|undefined|null|unknown|user|member|zenivora[\s_-]*(user|member))$/i.test(s)) return true;
  return false;
}

export function maskTelegramProfileName(userOrState = {}) {
  const firstRaw = typeof (userOrState?.firstName ?? userOrState?.first_name) === 'string'
    ? String(userOrState.firstName ?? userOrState.first_name).trim()
    : '';
  const lastRaw = typeof (userOrState?.lastName ?? userOrState?.last_name) === 'string'
    ? String(userOrState.lastName ?? userOrState.last_name).trim()
    : '';

  const firstClean = !isInvalidProfileToken(firstRaw) ? firstRaw : '';
  const lastClean = !isInvalidProfileToken(lastRaw) ? lastRaw : '';
  const source = firstClean || lastClean;

  if (!source) {
    return 'Me**r';
  }

  const chars = Array.from(source.replace(/\s+/g, ' ').trim());
  if (chars.length <= 1) {
    return `${chars[0]}*`;
  }
  if (chars.length === 2) {
    return `${chars[0]}*`;
  }
  if (chars.length === 3) {
    return `${chars[0]}*${chars[2]}`;
  }
  if (chars.length === 4) {
    return `${chars[0]}**${chars[3]}`;
  }
  const starCount = Math.min(6, Math.max(2, chars.length - 3));
  return `${chars[0]}${chars[1]}${'*'.repeat(starCount)}${chars[chars.length - 1]}`;
}

function cryptoRandomToken(length = 8) {
  const cryptoApi = globalThis.crypto;
  if (!cryptoApi || typeof cryptoApi.getRandomValues !== 'function') {
    throw new Error('SECURE_CRYPTO_UNAVAILABLE');
  }
  const alphabetLen = REF_ID_ALPHABET.length;
  const maxValid = Math.floor(256 / alphabetLen) * alphabetLen;
  const buf = new Uint8Array(1);
  let out = '';
  while (out.length < length) {
    cryptoApi.getRandomValues(buf);
    if (buf[0] < maxValid) {
      out += REF_ID_ALPHABET[buf[0] % alphabetLen];
    }
  }
  return out;
}

export function generateTransactionReferenceId(kind = 'withdraw', nowMs = Date.now(), existingIds = null) {
  const ts = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const d = new Date(ts);
  const yy = String(d.getUTCFullYear()).slice(-2);
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const prefix = kind === 'deposit' ? 'ZNV-D' : 'ZNV-W';
  const lookup = existingIds instanceof Set
    ? existingIds
    : (Array.isArray(existingIds) ? new Set(existingIds.map(x => String(x || ''))) : null);

  for (let i = 0; i < 12; i++) {
    const candidate = `${prefix}-${yy}${mm}${dd}-${cryptoRandomToken(8)}`;
    if (!lookup || !lookup.has(candidate)) {
      return candidate;
    }
  }
  return `${prefix}-${yy}${mm}${dd}-${cryptoRandomToken(10)}`;
}

export function buildWithdrawChannelCaption({ state, record, amount, wallet, txHash }) {
  const txUrl = buildBscScanTxUrl(txHash ?? record?.txHash);
  if (!txUrl) return null;
  const numericAmount = Number(amount);
  if (!Number.isFinite(numericAmount) || numericAmount <= 0) return null;

  const maskedUser = escapeTelegramHtml(maskTelegramProfileName(state));
  const maskedAddr = maskWalletAddress(wallet ?? record?.wallet);
  const lines = [
    '<b>🎉 Withdraw Successful</b>',
    `User: ${maskedUser}`,
    `Amount: $${numericAmount.toFixed(2)} USDT`
  ];
  if (maskedAddr) {
    lines.push(`Address: ${escapeTelegramHtml(maskedAddr)}`);
  }
  lines.push(
    `🔗 TXID: <a href="${escapeTelegramHtml(txUrl)}">View on BSC Scan</a>`,
    '━━━━━━━━━━━━━━━━━━',
    '✅ Payment has been completed successfully.',
    '',
    '👉 Join Now: @ZenivoraBot'
  );
  return lines.join('\n');
}

export function buildDepositChannelCaption({ state, record, amount, fromAddress, txHash }) {
  const txUrl = buildBscScanTxUrl(txHash ?? record?.txid);
  if (!txUrl) return null;
  const numericAmount = Number(amount);
  if (!Number.isFinite(numericAmount) || numericAmount <= 0) return null;

  const maskedUser = escapeTelegramHtml(maskTelegramProfileName(state));
  const rawSender = String(fromAddress ?? record?.fromAddress ?? '').trim();
  const maskedAddr = BSC_ADDRESS_RE.test(rawSender) ? maskWalletAddress(rawSender) : null;

  const lines = [
    '<b>🎉 Deposit Successful</b>',
    `User: ${maskedUser}`,
    `Amount: $${numericAmount.toFixed(2)} USDT`
  ];
  if (maskedAddr) {
    lines.push(`Address: ${escapeTelegramHtml(maskedAddr)}`);
  }
  lines.push(
    `🔗 TXID: <a href="${escapeTelegramHtml(txUrl)}">View on BSC Scan</a>`,
    '━━━━━━━━━━━━━━━━━━',
    '✅ Deposit has been completed successfully.',
    '',
    '👉 Join Now: @ZenivoraBot'
  );
  return lines.join('\n');
}

export function buildPrivateWithdrawDmMessage({ record, amount }) {
  const txUrl = buildBscScanTxUrl(record?.txHash);
  if (!txUrl) return null;
  const numericAmount = Number(amount);
  if (!Number.isFinite(numericAmount) || numericAmount <= 0) return null;

  const refId = escapeTelegramHtml(String(record?.referenceId || record?.id || ''));
  const maskedAddr = maskWalletAddress(record?.wallet);
  const lines = [
    '<b>🎉 Withdraw Successful</b>',
    `Status: ✅ ${escapeTelegramHtml(String(record?.status || 'Paid'))}`
  ];
  if (refId) {
    lines.push(`Reference ID: <code>${refId}</code>`);
  }
  lines.push(`Amount: $${numericAmount.toFixed(2)} USDT`);
  if (maskedAddr) {
    lines.push(`Address: ${escapeTelegramHtml(maskedAddr)}`);
  }
  lines.push(
    `🔗 TXID: <a href="${escapeTelegramHtml(txUrl)}">BSC Scan with tx</a>`,
    '━━━━━━━━━━━━━━━━━━',
    '✅ Payment has been completed successfully.'
  );
  return lines.join('\n');
}

export function buildPrivateDepositDmMessage({ record, amount }) {
  const txUrl = buildBscScanTxUrl(record?.txid);
  if (!txUrl) return null;
  const numericAmount = Number(amount);
  if (!Number.isFinite(numericAmount) || numericAmount <= 0) return null;

  const refId = escapeTelegramHtml(String(record?.referenceId || record?.id || ''));
  const rawSender = String(record?.fromAddress || '').trim();
  const maskedAddr = BSC_ADDRESS_RE.test(rawSender) ? maskWalletAddress(rawSender) : null;
  const lines = [
    '<b>🎉 Deposit Successful</b>',
    `Status: ✅ ${escapeTelegramHtml(String(record?.status || 'Locked (120h)'))}`
  ];
  if (refId) {
    lines.push(`Reference ID: <code>${refId}</code>`);
  }
  lines.push(`Amount: $${numericAmount.toFixed(2)} USDT`);
  if (maskedAddr) {
    lines.push(`Address: ${escapeTelegramHtml(maskedAddr)}`);
  }
  lines.push(
    `🔗 TXID: <a href="${escapeTelegramHtml(txUrl)}">BSC Scan with tx</a>`,
    '━━━━━━━━━━━━━━━━━━',
    '✅ Deposit has been completed successfully.'
  );
  return lines.join('\n');
}

export function validateSafeSpecialEventUrl(url, { allowDataImage = false } = {}) {
  const clean = String(url || '').trim();
  if (!clean) return { ok: true, value: '' };
  if (allowDataImage && SAFE_IMAGE_DATA_URL_RE.test(clean)) {
    if (clean.length > 380000) {
      return { ok: false, error: 'IMAGE_TOO_LARGE', message: 'Uploaded banner image is too large (max ~280KB).' };
    }
    return { ok: true, value: clean };
  }
  if (allowDataImage) {
    if (SAFE_HTTPS_URL_RE.test(clean) && clean.length <= 512) {
      return { ok: true, value: clean };
    }
    return { ok: false, error: 'INVALID_BANNER_URL', message: 'Banner image must be an https:// URL or PNG/JPEG/WEBP image.' };
  }
  if (SAFE_HTTP_URL_RE.test(clean) && clean.length <= 512) {
    return { ok: true, value: clean };
  }
  return { ok: false, error: 'INVALID_CTA_URL', message: 'Event link must start with https:// or http://.' };
}

export function normalizeSpecialEvent(raw = {}) {
  if (!raw || typeof raw !== 'object' || !raw.id || !raw.title) return null;
  const bannerRes = validateSafeSpecialEventUrl(raw.bannerUrl || '', { allowDataImage: true });
  const ctaRes = validateSafeSpecialEventUrl(raw.ctaUrl || '', { allowDataImage: false });
  const startDate = raw.startDate !== null && raw.startDate !== undefined && raw.startDate !== '' && Number.isFinite(Number(raw.startDate))
    ? Number(raw.startDate)
    : null;
  const endDate = raw.endDate !== null && raw.endDate !== undefined && raw.endDate !== '' && Number.isFinite(Number(raw.endDate))
    ? Number(raw.endDate)
    : null;
  return {
    id: String(raw.id).trim(),
    title: String(raw.title).trim().slice(0, 120),
    description: String(raw.description || '').trim().slice(0, 600),
    bannerUrl: bannerRes.ok ? bannerRes.value : '',
    ctaText: String(raw.ctaText || '').trim().slice(0, 40),
    ctaUrl: ctaRes.ok ? ctaRes.value : '',
    startDate,
    endDate,
    enabled: raw.enabled !== false,
    createdAt: Number(raw.createdAt) || Date.now(),
    updatedAt: Number(raw.updatedAt) || Number(raw.createdAt) || Date.now()
  };
}

export function normalizeSpecialEventsList(list) {
  if (!Array.isArray(list)) return [];
  return list
    .map(normalizeSpecialEvent)
    .filter(Boolean)
    .slice(0, 30)
    .sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
}

export function validateSpecialEventPayload(body = {}, existing = null, nowMs = Date.now()) {
  const title = String(body.title || '').trim();
  if (title.length < 2 || title.length > 120) {
    return { ok: false, error: 'INVALID_EVENT_TITLE', message: 'Event title must be 2–120 characters.' };
  }
  const description = String(body.description || '').trim();
  if (description.length > 600) {
    return { ok: false, error: 'INVALID_EVENT_DESCRIPTION', message: 'Event description cannot exceed 600 characters.' };
  }
  const bannerCheck = validateSafeSpecialEventUrl(body.bannerUrl || '', { allowDataImage: true });
  if (!bannerCheck.ok) {
    return bannerCheck;
  }
  const ctaCheck = validateSafeSpecialEventUrl(body.ctaUrl || '', { allowDataImage: false });
  if (!ctaCheck.ok) {
    return ctaCheck;
  }
  const ctaText = String(body.ctaText || '').trim().slice(0, 40);

  let startDate = null;
  if (body.startDate !== null && body.startDate !== undefined && body.startDate !== '') {
    const parsedStart = typeof body.startDate === 'number' ? body.startDate : Date.parse(String(body.startDate));
    if (!Number.isFinite(parsedStart)) {
      return { ok: false, error: 'INVALID_START_DATE', message: 'Invalid event start date.' };
    }
    startDate = parsedStart;
  }

  let endDate = null;
  if (body.endDate !== null && body.endDate !== undefined && body.endDate !== '') {
    const parsedEnd = typeof body.endDate === 'number' ? body.endDate : Date.parse(String(body.endDate));
    if (!Number.isFinite(parsedEnd)) {
      return { ok: false, error: 'INVALID_END_DATE', message: 'Invalid event end date.' };
    }
    endDate = parsedEnd;
  }

  if (startDate !== null && endDate !== null && endDate < startDate) {
    return { ok: false, error: 'INVALID_DATE_RANGE', message: 'Event end date must be after start date.' };
  }

  const eventId = existing?.id || `EVT-${nowMs.toString(36).toUpperCase()}-${cryptoRandomToken(4)}`;
  return {
    ok: true,
    event: {
      id: eventId,
      title,
      description,
      bannerUrl: bannerCheck.value,
      ctaText: ctaText || (ctaCheck.value ? 'Learn More' : ''),
      ctaUrl: ctaCheck.value,
      startDate,
      endDate,
      enabled: body.enabled !== false,
      createdAt: existing?.createdAt || nowMs,
      updatedAt: nowMs
    }
  };
}

export function getActiveSpecialEvents(appConfig, nowMs = Date.now()) {
  const events = normalizeSpecialEventsList(appConfig?.specialEvents);
  const ts = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  return events.filter(ev => {
    if (!ev || ev.enabled !== true) return false;
    if (ev.startDate !== null && ts < ev.startDate) return false;
    if (ev.endDate !== null && ts > ev.endDate) return false;
    return true;
  });
}

export const WELCOME_START_CAPTION = [
  '🎉 Registration is almost complete! Open the app to launch your personal AI agent 🤖 📈',
  '',
  '💵 Top up your balance in USDT to raise the agent level and increase daily income 🚀',
  '',
  '👥 Invite partners and friends — get generous rewards for their registration and trading activity! 🎁 ✨'
].join('\n');

export const WELCOME_OPEN_APP_BUTTON_TEXT = '🚀 Open Zenivora App';

export function buildStartWelcomeReplyMarkup(miniAppUrl) {
  const cleanUrl = String(miniAppUrl || '').trim();
  if (!cleanUrl) return null;
  try {
    const parsed = new URL(cleanUrl);
    if (parsed.protocol !== 'https:') return null;
  } catch {
    return null;
  }
  return {
    inline_keyboard: [[{ text: WELCOME_OPEN_APP_BUTTON_TEXT, web_app: { url: cleanUrl } }]]
  };
}

