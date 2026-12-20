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

export const DEFAULT_OFFICIAL_MINI_APP_URL = 'https://zenithearn.github.io/zenith-dashboard/';
export const DAILY_PROFIT_READY_MESSAGE = '🎉 Your Daily Profit Is Ready!\nYour daily profit is now available. Open Zenivora and claim your reward!';
export const DAILY_PROFIT_BUTTON_TEXT = '🚀 Open Zenivora';
export const MYSTERY_PACK_AVAILABLE_MESSAGE = '🎁 Mystery Pack Available!\nYou have received a new Mystery Pack. Open Zenivora and enjoy your reward!';
export const MYSTERY_PACK_BUTTON_TEXT = '🎁 Open Zenivora';
export const NOTIFY_RETRY_QUEUE_KEY = 'zenivora:notify:retry:queue';
export const NOTIFY_KEY_PREFIX = 'zenivora:notify:';
export const MAX_NOTIFY_RETRY_ATTEMPTS = 5;
export const NOTIFY_SENDING_LEASE_MS = 2 * 60 * 1000;
export const NOTIFY_BASE_RETRY_DELAY_MS = 5 * 60 * 1000;
export const NOTIFY_MAX_RETRY_DELAY_MS = 60 * 60 * 1000;
export const NOTIFY_BATCH_LIMIT_PER_RUN = 50;

export function resolveOfficialMiniAppUrl(envOrVars = {}) {
  const candidates = [
    envOrVars?.WEBAPP_URL,
    envOrVars?.APP_URL,
    DEFAULT_OFFICIAL_MINI_APP_URL
  ];
  for (const candidate of candidates) {
    const raw = String(candidate || '').trim();
    if (!raw) continue;
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === 'https:') {
        return raw;
      }
    } catch {}
  }
  return DEFAULT_OFFICIAL_MINI_APP_URL;
}

export function isValidPrivateTelegramChatId(chatId) {
  const clean = String(chatId ?? '').trim().replace(/^tg_/, '').replace(/_tg$/, '');
  return /^[1-9]\d*$/.test(clean);
}

export function normalizePrivateTelegramChatId(chatId) {
  const clean = String(chatId ?? '').trim().replace(/^tg_/, '').replace(/_tg$/, '');
  return /^[1-9]\d*$/.test(clean) ? clean : null;
}

export function buildMiniAppInlineKeyboard(buttonText, miniAppUrl) {
  const label = String(buttonText || '').trim();
  const cleanUrl = String(miniAppUrl || '').trim();
  if (!label || !cleanUrl) return null;
  try {
    const parsed = new URL(cleanUrl);
    if (parsed.protocol !== 'https:') return null;
  } catch {
    return null;
  }
  return {
    inline_keyboard: [[{ text: label, web_app: { url: cleanUrl } }]]
  };
}

export function buildDailyProfitEventId(userId, nextClaimAt) {
  const cleanUid = normalizePrivateTelegramChatId(userId);
  const ts = Math.floor(Number(nextClaimAt));
  if (!cleanUid || !Number.isFinite(ts) || ts <= 0) return null;
  return `daily_profit:${cleanUid}:${ts}`;
}

export function buildMysteryPackEventId(userId, source = 'pack', grantId = '') {
  const cleanUid = normalizePrivateTelegramChatId(userId);
  const cleanSource = String(source || 'pack').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 32) || 'pack';
  const cleanGrant = String(grantId || '').trim().replace(/[^A-Za-z0-9_:-]/g, '').slice(0, 96);
  if (!cleanUid || !cleanGrant) return null;
  return `mystery_pack:${cleanUid}:${cleanSource}:${cleanGrant}`;
}

export function buildDailyProfitNotificationPayload({ userId, nextClaimAt, miniAppUrl }) {
  const chatId = normalizePrivateTelegramChatId(userId);
  const eventId = buildDailyProfitEventId(chatId, nextClaimAt);
  const replyMarkup = buildMiniAppInlineKeyboard(DAILY_PROFIT_BUTTON_TEXT, miniAppUrl);
  if (!chatId || !eventId || !replyMarkup) return null;
  return {
    eventId,
    eventType: 'daily_profit_ready',
    userId: chatId,
    chat_id: chatId,
    text: DAILY_PROFIT_READY_MESSAGE,
    reply_markup: replyMarkup
  };
}

export function buildMysteryPackNotificationPayload({ userId, source, grantId, miniAppUrl }) {
  const chatId = normalizePrivateTelegramChatId(userId);
  const eventId = buildMysteryPackEventId(chatId, source, grantId);
  const replyMarkup = buildMiniAppInlineKeyboard(MYSTERY_PACK_BUTTON_TEXT, miniAppUrl);
  if (!chatId || !eventId || !replyMarkup) return null;
  return {
    eventId,
    eventType: 'mystery_pack_available',
    source: String(source || 'pack'),
    userId: chatId,
    chat_id: chatId,
    text: MYSTERY_PACK_AVAILABLE_MESSAGE,
    reply_markup: replyMarkup
  };
}

export function isAmbiguousDeliveryError(errOrInfo = {}) {
  const name = String(errOrInfo?.name || '').trim();
  const reason = String(errOrInfo?.reason || '').trim().toUpperCase();
  const code = Number(errOrInfo?.statusCode || errOrInfo?.errorCode || 0);
  if (code >= 400 && code < 600) {
    // Server returned an explicit HTTP response; not an ambiguous lost response.
    return false;
  }
  return (
    name === 'AbortError' ||
    reason === 'TIMEOUT' ||
    reason === 'AMBIGUOUS_DELIVERY_TIMEOUT' ||
    reason === 'NETWORK_ERROR' ||
    reason === 'AMBIGUOUS_NETWORK_ERROR' ||
    reason === 'EXPIRED_SENDING_LEASE'
  );
}

export function classifyTelegramDeliveryError({ statusCode = 0, errorCode = 0, description = '', reason = '' } = {}) {
  const code = Number(errorCode || statusCode || 0);
  const desc = String(description || reason || '').toLowerCase();

  if (reason === 'INVALID_CHAT_ID' || reason === 'INVALID_PAYLOAD' || reason === 'INVALID_MINI_APP_URL') {
    return { permanent: true, ambiguous: false, reason, retryAfterSec: 0 };
  }
  if (reason === 'MISSING_BOT_TOKEN') {
    return { permanent: false, ambiguous: false, reason: 'MISSING_BOT_TOKEN', retryAfterSec: 0, preserveAttempt: true };
  }
  if (isAmbiguousDeliveryError({ statusCode, errorCode, reason })) {
    const ambReason = reason === 'TIMEOUT' || reason === 'AMBIGUOUS_DELIVERY_TIMEOUT'
      ? 'AMBIGUOUS_DELIVERY_TIMEOUT'
      : (reason === 'EXPIRED_SENDING_LEASE' ? 'EXPIRED_SENDING_LEASE' : 'AMBIGUOUS_NETWORK_ERROR');
    return { permanent: false, ambiguous: true, reason: ambReason, retryAfterSec: 0 };
  }
  if (code === 403) {
    return { permanent: true, ambiguous: false, reason: 'BOT_BLOCKED_OR_FORBIDDEN', retryAfterSec: 0 };
  }
  if (
    code === 400 &&
    (
      desc.includes('chat not found') ||
      desc.includes('user not found') ||
      desc.includes('peer_id_invalid') ||
      desc.includes("bot can't initiate") ||
      desc.includes('user is deactivated') ||
      desc.includes('have no rights') ||
      desc.includes('chat_write_forbidden') ||
      desc.includes('chat_id is empty')
    )
  ) {
    return { permanent: true, ambiguous: false, reason: 'UNREACHABLE_PRIVATE_CHAT', retryAfterSec: 0 };
  }
  if (code === 429) {
    return { permanent: false, ambiguous: false, reason: 'TELEGRAM_RATE_LIMITED', retryAfterSec: 0 };
  }
  if (code >= 500) {
    return { permanent: false, ambiguous: false, reason: reason || `HTTP_${code}`, retryAfterSec: 0 };
  }
  if (
    desc.includes('blocked by the user') ||
    desc.includes('user is deactivated') ||
    desc.includes("bot can't initiate")
  ) {
    return { permanent: true, ambiguous: false, reason: 'BOT_BLOCKED_OR_FORBIDDEN', retryAfterSec: 0 };
  }
  return { permanent: false, ambiguous: false, reason: reason || 'TELEGRAM_API_ERROR', retryAfterSec: 0 };
}

export function computeNotifyRetryDelayMs(attempts = 1, retryAfterSec = 0) {
  const retrySecNum = Number(retryAfterSec);
  if (Number.isFinite(retrySecNum) && retrySecNum > 0) {
    return Math.min(NOTIFY_MAX_RETRY_DELAY_MS, Math.max(60 * 1000, Math.ceil(retrySecNum * 1000)));
  }
  const safeAttempt = Math.max(1, Math.min(MAX_NOTIFY_RETRY_ATTEMPTS, Math.floor(Number(attempts) || 1)));
  return Math.min(NOTIFY_MAX_RETRY_DELAY_MS, NOTIFY_BASE_RETRY_DELAY_MS * Math.pow(2, safeAttempt - 1));
}

/**
 * Determines whether a user qualifies for the automatic "Daily Profit Is Ready"
 * private-chat notification based on backend 24-hour claim cooldown completion.
 * Never triggers before cooldown expiry, while paused/suspended, or for users
 * with no prior completed claim cycle timestamp.
 */
export function evaluateDailyProfitNotificationEligibility(state, accrual, config = {}, nowMs = Date.now()) {
  if (!state || typeof state !== 'object') {
    return { eligible: false, reason: 'USER_NOT_FOUND' };
  }
  const userId = normalizePrivateTelegramChatId(state.userId);
  if (!userId) {
    return { eligible: false, reason: 'INVALID_USER_ID' };
  }
  if (state.status === 'suspended') {
    return { eligible: false, reason: 'USER_SUSPENDED' };
  }
  if (config?.miningEnabled === false || state.miningDisabled) {
    return { eligible: false, reason: 'MINING_DISABLED' };
  }
  const safeNow = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const nextClaimAt = Number(accrual?.nextFreeMiningClaimAt);
  const lastClaimAt = Number(accrual?.lastFreeMiningClaimAt);
  const hasCooldownCycle = (Number.isFinite(nextClaimAt) && nextClaimAt > 0) || (Number.isFinite(lastClaimAt) && lastClaimAt > 0);
  if (!hasCooldownCycle) {
    return { eligible: false, reason: 'NO_PRIOR_CLAIM_CYCLE' };
  }
  const effectiveNextClaimAt = Number.isFinite(nextClaimAt) && nextClaimAt > 0
    ? nextClaimAt
    : (lastClaimAt + 24 * 60 * 60 * 1000);
  if (safeNow < effectiveNextClaimAt) {
    return { eligible: false, reason: 'COOLDOWN_ACTIVE', nextClaimAt: effectiveNextClaimAt, remainingMs: effectiveNextClaimAt - safeNow };
  }
  if (accrual?.eligible !== true || accrual?.canClaim !== true) {
    return { eligible: false, reason: 'NOT_CLAIMABLE', nextClaimAt: effectiveNextClaimAt };
  }
  const eventId = buildDailyProfitEventId(userId, effectiveNextClaimAt);
  if (!eventId) {
    return { eligible: false, reason: 'INVALID_EVENT_ID' };
  }
  return {
    eligible: true,
    userId,
    nextClaimAt: effectiveNextClaimAt,
    eventId
  };
}


