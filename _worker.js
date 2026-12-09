// Cloudflare Worker for Zenivora Mini App & Complete Admin Panel
// Production Worker URL: https://zenith-backend.hamidalipq.workers.dev

const INITIAL_TASKS = [
  {
    id: 'task_channel',
    title: 'Join Our Telegram Channel',
    description: 'Join the official update channel for news',
    reward: 0.01,
    url: 'https://t.me/ZenivoraUpdate',
    verificationType: 'telegram_channel',
    chatTarget: '@ZenivoraUpdate',
    enabled: true,
    createdAt: 1700000000000
  },
  {
    id: 'task_group',
    title: 'Join Our Telegram Group',
    description: 'Join our official community group chat',
    reward: 0.01,
    url: 'https://t.me/ZenivoraCommunity',
    verificationType: 'telegram_group',
    chatTarget: '@ZenivoraCommunity',
    enabled: true,
    createdAt: 1700000000001
  }
];

const DEFAULT_MINING_TIERS = [
  { id: 'starter', name: 'Starter', minAmount: 3, maxAmount: 14.99, dailyRate: 2.5, enabled: true },
  { id: 'bronze', name: 'Bronze', minAmount: 15, maxAmount: 24.99, dailyRate: 3.0, enabled: true },
  { id: 'silver', name: 'Silver', minAmount: 25, maxAmount: 49.99, dailyRate: 3.5, enabled: true },
  { id: 'gold', name: 'Gold', minAmount: 50, maxAmount: 99.99, dailyRate: 4.0, enabled: true },
  { id: 'vip', name: 'VIP', minAmount: 100, maxAmount: null, dailyRate: 4.5, enabled: true }
];

const DEFAULT_REFERRAL_RATES = {
  level1: 10,
  level2: 3,
  level3: 2,
  level4: 1,
  level5: 1
};

const APP_CONFIG_KEY = 'zenivora:config:app';
const TASKS_CONFIG_KEY = 'zenivora:tasks:config';
const GIFTS_CONFIG_KEY = 'zenivora:gifts:config';
const AUDIT_LOG_KEY = 'zenivora:audit:logs';
const USER_INDEX_KEY = 'zenivora:users:index';

function getKV(env) {
  if (env) {
    if (env.ZENIVORA_KV && typeof env.ZENIVORA_KV.get === 'function') return env.ZENIVORA_KV;
    if (env['zenivora-kv'] && typeof env['zenivora-kv'].get === 'function') return env['zenivora-kv'];
    if (env.zenivora_kv && typeof env.zenivora_kv.get === 'function') return env.zenivora_kv;
    if (env.ZENIVORA && typeof env.ZENIVORA.get === 'function') return env.ZENIVORA;
  }
  if (typeof globalThis !== 'undefined') {
    if (globalThis.ZENIVORA_KV && typeof globalThis.ZENIVORA_KV.get === 'function') return globalThis.ZENIVORA_KV;
    if (globalThis['zenivora-kv'] && typeof globalThis['zenivora-kv'].get === 'function') return globalThis['zenivora-kv'];
    if (globalThis.zenivora_kv && typeof globalThis.zenivora_kv.get === 'function') return globalThis.zenivora_kv;
  }
  return null;
}

function cleanUserIdStr(userId) {
  return String(userId || '').trim().replace(/^tg_/, '').replace(/_tg$/, '');
}

function getCanonicalUserKey(userId) {
  return `zenivora:user:${cleanUserIdStr(userId)}`;
}

const FREE_MINING_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const FREE_MINING_REWARD = 0.01;
const activeFreeMiningClaims = new Set();

const DEFAULT_MIN_WITHDRAWAL = 0.10;
const DEFAULT_WITHDRAWAL_FEE = 0.00;
const WITHDRAWAL_INDEX_KEY = 'zenivora:withdrawals:index';
const ALLOWED_WITHDRAWAL_STATUSES = ['Pending', 'Approved', 'Rejected', 'Paid'];
const WITHDRAWAL_TRANSITIONS = {
  Pending: ['Approved', 'Rejected', 'Paid'],
  Approved: ['Rejected', 'Paid'],
  Rejected: [],
  Paid: []
};
const activeWithdrawalRequests = new Set();
const activeTelegramNotifyInFlight = new Set();
const sentTelegramNotifyKeys = new Set();

const SHARED_DEPOSIT_ADDRESS = '0x3cCe1f7643f8FbB427c2439e712FA95550178Cf1';
const BSC_USDT_CONTRACT = '0x55d398326f99059ff775485246999027b3197955';
const ERC20_TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const MIN_DEPOSIT_AMOUNT = 3.00;
const DEPOSIT_LOCK_MS = 120 * 60 * 60 * 1000;
const DEFAULT_BSC_RPC_URL = 'https://bsc-dataseed.binance.org';
const DEFAULT_BSC_MIN_CONFIRMATIONS = 3;
const DEPOSIT_INDEX_KEY = 'zenivora:deposits:index';
const DEPOSIT_LOCKED_INDEX_KEY = 'zenivora:deposits:locked';
const ALLOWED_DEPOSIT_STATUSES = ['Pending Review', 'Locked (120h)', 'Completed', 'Rejected'];
const activeDepositTxLocks = new Set();
const activeDepositUnlockLocks = new Set();
const activeAdminDepositLocks = new Set();
const activeAdminWithdrawalLocks = new Set();

function roundUsd(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + Number.EPSILON) * 100) / 100;
}

function formatUsdtFromWei(weiBigInt) {
  const whole = weiBigInt / 1000000000000000000n;
  const frac = (weiBigInt % 1000000000000000000n).toString().padStart(18, '0').slice(0, 4).replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}.00`;
}

function getDefaultAppConfig(env) {
  const envMinW = parseFloat(env?.MIN_WITHDRAW_AMOUNT);
  const envFeeW = parseFloat(env?.WITHDRAW_FEE);
  return {
    maintenanceMode: false,
    maintenanceMessage: 'Zenivora is undergoing scheduled maintenance. Please check back shortly.',
    minDeposit: MIN_DEPOSIT_AMOUNT,
    minWithdrawal: Number.isFinite(envMinW) && envMinW > 0 ? roundUsd(envMinW) : DEFAULT_MIN_WITHDRAWAL,
    withdrawalFee: Number.isFinite(envFeeW) && envFeeW >= 0 ? roundUsd(envFeeW) : DEFAULT_WITHDRAWAL_FEE,
    depositAddress: SHARED_DEPOSIT_ADDRESS,
    payoutChannelUrl: 'https://t.me/zenivorapay',
    supportUrl: 'https://t.me/ZenivoraCommunity',
    telegramNotifications: {
      deposits: true,
      withdrawals: true,
      adminActions: true
    },
    miningEnabled: true,
    freeMiningReward: FREE_MINING_REWARD,
    miningTiers: DEFAULT_MINING_TIERS.map(t => ({ ...t })),
    referralRates: { ...DEFAULT_REFERRAL_RATES },
    announcement: {
      title: '',
      text: '',
      published: false,
      expiresAt: null,
      updatedAt: null
    },
    updatedAt: 0
  };
}

function normalizeMiningTiers(tiers) {
  if (!Array.isArray(tiers) || tiers.length === 0) {
    return DEFAULT_MINING_TIERS.map(t => ({ ...t }));
  }
  return tiers
    .filter(t => t && typeof t === 'object')
    .map((t, idx) => ({
      id: String(t.id || `tier_${idx + 1}`).trim(),
      name: String(t.name || `Tier ${idx + 1}`).trim(),
      minAmount: roundUsd(t.minAmount),
      maxAmount: t.maxAmount !== null && t.maxAmount !== undefined && t.maxAmount !== '' ? roundUsd(t.maxAmount) : null,
      dailyRate: Math.round((Number(t.dailyRate) || 0) * 100) / 100,
      enabled: t.enabled !== false
    }))
    .sort((a, b) => a.minAmount - b.minAmount);
}

async function getAppConfig(env) {
  const kv = getKV(env);
  const base = getDefaultAppConfig(env);
  if (!kv) return base;
  try {
    const raw = await kv.get(APP_CONFIG_KEY);
    if (!raw) return base;
    const saved = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!saved || typeof saved !== 'object') return base;
    return {
      ...base,
      ...saved,
      minDeposit: Number.isFinite(Number(saved.minDeposit)) && Number(saved.minDeposit) > 0 ? roundUsd(saved.minDeposit) : base.minDeposit,
      minWithdrawal: Number.isFinite(Number(saved.minWithdrawal)) && Number(saved.minWithdrawal) > 0 ? roundUsd(saved.minWithdrawal) : base.minWithdrawal,
      withdrawalFee: Number.isFinite(Number(saved.withdrawalFee)) && Number(saved.withdrawalFee) >= 0 ? roundUsd(saved.withdrawalFee) : base.withdrawalFee,
      depositAddress: /^0x[a-fA-F0-9]{40}$/.test(String(saved.depositAddress || '').trim()) ? String(saved.depositAddress).trim() : base.depositAddress,
      miningEnabled: saved.miningEnabled !== false,
      freeMiningReward: Number.isFinite(Number(saved.freeMiningReward)) && Number(saved.freeMiningReward) >= 0 ? roundUsd(saved.freeMiningReward) : base.freeMiningReward,
      miningTiers: normalizeMiningTiers(saved.miningTiers),
      referralRates: {
        level1: Number.isFinite(Number(saved.referralRates?.level1)) ? Number(saved.referralRates.level1) : base.referralRates.level1,
        level2: Number.isFinite(Number(saved.referralRates?.level2)) ? Number(saved.referralRates.level2) : base.referralRates.level2,
        level3: Number.isFinite(Number(saved.referralRates?.level3)) ? Number(saved.referralRates.level3) : base.referralRates.level3,
        level4: Number.isFinite(Number(saved.referralRates?.level4)) ? Number(saved.referralRates.level4) : base.referralRates.level4,
        level5: Number.isFinite(Number(saved.referralRates?.level5)) ? Number(saved.referralRates.level5) : base.referralRates.level5
      },
      telegramNotifications: {
        deposits: saved.telegramNotifications?.deposits !== false,
        withdrawals: saved.telegramNotifications?.withdrawals !== false,
        adminActions: saved.telegramNotifications?.adminActions !== false
      },
      announcement: {
        title: String(saved.announcement?.title || ''),
        text: String(saved.announcement?.text || ''),
        published: Boolean(saved.announcement?.published),
        expiresAt: saved.announcement?.expiresAt ? Number(saved.announcement.expiresAt) : null,
        updatedAt: saved.announcement?.updatedAt ? Number(saved.announcement.updatedAt) : null
      }
    };
  } catch (e) {
    return base;
  }
}

async function saveAppConfig(nextConfig, env) {
  const kv = getKV(env);
  if (!kv) throw new Error('KV_NOT_BOUND');
  const payload = { ...nextConfig, updatedAt: Date.now() };
  await kv.put(APP_CONFIG_KEY, JSON.stringify(payload));
  return payload;
}

function extractChatTargetFromUrl(urlStr) {
  const raw = String(urlStr || '').trim();
  const m = raw.match(/t\.me\/([A-Za-z0-9_]+)/i);
  if (m && m[1]) return `@${m[1]}`;
  if (raw.startsWith('@')) return raw;
  return '';
}

function normalizeTaskList(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter(t => t && typeof t === 'object' && t.id)
    .map(t => ({
      id: String(t.id).trim(),
      title: String(t.title || '').trim(),
      description: String(t.description || '').trim(),
      reward: roundUsd(Number(t.reward) >= 0 ? Number(t.reward) : 0.01),
      url: String(t.url || '').trim(),
      verificationType: ['telegram_channel', 'telegram_group', 'link_visit', 'manual'].includes(t.verificationType)
        ? t.verificationType
        : 'telegram_channel',
      chatTarget: String(t.chatTarget || extractChatTargetFromUrl(t.url) || '').trim(),
      enabled: t.enabled !== false,
      createdAt: Number(t.createdAt) || Date.now(),
      updatedAt: Number(t.updatedAt) || Number(t.createdAt) || Date.now()
    }));
}

async function getTasksConfig(env) {
  const kv = getKV(env);
  if (!kv) return INITIAL_TASKS.map(t => ({ ...t }));
  const raw = await kv.get(TASKS_CONFIG_KEY);
  if (!raw) {
    const seeded = INITIAL_TASKS.map(t => ({ ...t }));
    await kv.put(TASKS_CONFIG_KEY, JSON.stringify(seeded));
    return seeded;
  }
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!Array.isArray(parsed)) return INITIAL_TASKS.map(t => ({ ...t }));
  return normalizeTaskList(parsed);
}

async function saveTasksConfig(list, env) {
  const kv = getKV(env);
  if (!kv) throw new Error('KV_NOT_BOUND');
  const normalized = normalizeTaskList(list);
  await kv.put(TASKS_CONFIG_KEY, JSON.stringify(normalized));
  return normalized;
}

function normalizeGiftList(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter(g => g && typeof g === 'object' && g.code)
    .map(g => ({
      id: String(g.id || g.code),
      code: String(g.code).trim().toUpperCase(),
      reward: roundUsd(g.reward),
      maxUses: Math.max(1, parseInt(g.maxUses, 10) || 1),
      usedCount: Math.max(0, parseInt(g.usedCount, 10) || (Array.isArray(g.redeemedBy) ? g.redeemedBy.length : 0)),
      expiresAt: g.expiresAt ? Number(g.expiresAt) : null,
      enabled: g.enabled !== false,
      redeemedBy: Array.isArray(g.redeemedBy) ? g.redeemedBy : [],
      createdAt: Number(g.createdAt) || Date.now(),
      updatedAt: Number(g.updatedAt) || Number(g.createdAt) || Date.now()
    }))
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

async function getGiftsConfig(env) {
  const kv = getKV(env);
  if (!kv) return [];
  const raw = await kv.get(GIFTS_CONFIG_KEY);
  if (!raw) return [];
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return normalizeGiftList(parsed);
}

async function saveGiftsConfig(list, env) {
  const kv = getKV(env);
  if (!kv) throw new Error('KV_NOT_BOUND');
  const normalized = normalizeGiftList(list);
  await kv.put(GIFTS_CONFIG_KEY, JSON.stringify(normalized));
  return normalized;
}

async function getAuditLogs(env) {
  const kv = getKV(env);
  if (!kv) return [];
  const raw = await kv.get(AUDIT_LOG_KEY);
  if (!raw) return [];
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!Array.isArray(parsed)) return [];
  return parsed
    .filter(item => item && typeof item === 'object')
    .sort((a, b) => (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0));
}

async function appendAuditLog({ adminId, authMethod, action, target, previousValue, newValue, reason }, env) {
  const kv = getKV(env);
  if (!kv) return null;
  const current = await getAuditLogs(env);
  const entry = {
    id: `AUD-${Date.now()}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`,
    adminId: String(adminId || 'admin'),
    authMethod: String(authMethod || 'admin_secret'),
    action: String(action || 'ADMIN_ACTION'),
    target: String(target || ''),
    previousValue: previousValue !== undefined ? previousValue : null,
    newValue: newValue !== undefined ? newValue : null,
    reason: reason ? String(reason).trim() : null,
    timestamp: Date.now()
  };
  current.unshift(entry);
  if (current.length > 1000) current.length = 1000;
  await kv.put(AUDIT_LOG_KEY, JSON.stringify(current));
  return entry;
}

function getActiveAnnouncement(appConfig) {
  const ann = appConfig?.announcement;
  if (!ann || !ann.published || !ann.text) return null;
  if (ann.expiresAt && Date.now() > Number(ann.expiresAt)) return null;
  return {
    title: ann.title || 'Announcement',
    text: ann.text,
    published: true,
    expiresAt: ann.expiresAt || null,
    updatedAt: ann.updatedAt || null
  };
}

function normalizeDeposits(list, depositAddressFallback = SHARED_DEPOSIT_ADDRESS) {
  if (!Array.isArray(list)) return [];
  return list
    .filter(item => item && typeof item === 'object' && item.id)
    .map(item => ({
      id: String(item.id),
      userId: String(item.userId || ''),
      amount: roundUsd(item.amount),
      txid: String(item.txid || '').toLowerCase(),
      depositAddress: item.depositAddress ? String(item.depositAddress) : depositAddressFallback,
      network: 'BNB Smart Chain (BEP20)',
      token: 'USDT',
      status: ALLOWED_DEPOSIT_STATUSES.includes(item.status) ? item.status : 'Pending Review',
      createdAt: Number(item.createdAt) || Date.now(),
      updatedAt: Number(item.updatedAt) || Number(item.createdAt) || Date.now(),
      approvedAt: item.approvedAt ? Number(item.approvedAt) : null,
      unlockAt: item.unlockAt ? Number(item.unlockAt) : null,
      unlockedAt: item.unlockedAt ? Number(item.unlockedAt) : null,
      credited: Boolean(item.credited),
      unlocked: Boolean(item.unlocked),
      confirmations: item.confirmations !== undefined && item.confirmations !== null ? Number(item.confirmations) : null,
      blockNumber: item.blockNumber !== undefined && item.blockNumber !== null ? Number(item.blockNumber) : null,
      verifiedAmount: item.verifiedAmount !== undefined && item.verifiedAmount !== null ? roundUsd(item.verifiedAmount) : null,
      fromAddress: item.fromAddress ? String(item.fromAddress) : null,
      adminNote: item.adminNote ? String(item.adminNote) : null
    }))
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

function getActiveLockedDeposits(deposits) {
  if (!Array.isArray(deposits)) return [];
  return deposits
    .filter(item =>
      item &&
      item.status === 'Locked (120h)' &&
      item.credited === true &&
      item.unlocked !== true &&
      Number(item.unlockAt) > 0
    )
    .map(item => ({
      id: String(item.id),
      amount: roundUsd(item.verifiedAmount ?? item.amount),
      approvedAt: item.approvedAt ? Number(item.approvedAt) : null,
      unlockAt: Number(item.unlockAt),
      status: 'Locked (120h)'
    }))
    .filter(item => item.amount > 0)
    .sort((a, b) => a.unlockAt - b.unlockAt);
}

function normalizeWithdrawals(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter(item => item && typeof item === 'object' && item.id)
    .map(item => ({
      id: String(item.id),
      requestId: item.requestId ? String(item.requestId) : null,
      userId: String(item.userId || ''),
      amount: roundUsd(item.amount),
      fee: roundUsd(item.fee || 0),
      netAmount: roundUsd(item.netAmount !== undefined ? item.netAmount : (roundUsd(item.amount) - roundUsd(item.fee || 0))),
      wallet: String(item.wallet || ''),
      status: ALLOWED_WITHDRAWAL_STATUSES.includes(item.status) ? item.status : 'Pending',
      txHash: item.txHash ? String(item.txHash) : null,
      adminNote: item.adminNote ? String(item.adminNote) : null,
      createdAt: Number(item.createdAt) || Date.now(),
      updatedAt: Number(item.updatedAt) || Number(item.createdAt) || Date.now(),
      paidAt: item.paidAt ? Number(item.paidAt) : null,
      refunded: Boolean(item.refunded)
    }))
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

function runInBackground(ctx, promise) {
  const safePromise = Promise.resolve(promise).catch(() => {});
  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(safePromise);
  }
  return safePromise;
}

function resolveTelegramBotToken(env) {
  return String(env?.TELEGRAM_BOT_TOKEN || env?.BOT_TOKEN || '')
    .trim()
    .replace(/^["']+|["']+$/g, '')
    .trim();
}

function resolveNotificationChatId(env) {
  const raw = String(
    env?.TELEGRAM_NOTIFICATION_CHAT_ID ||
    env?.TELEGRAM_ADMIN_CHAT_ID ||
    env?.NOTIFICATION_CHANNEL_ID ||
    ''
  )
    .trim()
    .replace(/^["']+|["']+$/g, '')
    .trim();
  if (!raw) return '';
  const tmeMatch = raw.match(/^(?:https?:\/\/)?t\.me\/([A-Za-z0-9_]+)\/?$/i);
  if (tmeMatch && tmeMatch[1]) {
    return `@${tmeMatch[1]}`;
  }
  return raw;
}

function escapeTelegramHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function redactTelegramSecrets(text) {
  return String(text || 'Unknown error').replace(/bot\d+:[a-zA-Z0-9_-]+/gi, 'bot[REDACTED]');
}

async function verifyTelegramNotificationChannel(env) {
  const botToken = resolveTelegramBotToken(env);
  const chatId = resolveNotificationChatId(env);
  if (!botToken) {
    return {
      ok: false,
      botConfigured: false,
      chatConfigured: Boolean(chatId),
      canPostMessages: false,
      reason: 'MISSING_BOT_TOKEN',
      message: 'TELEGRAM_BOT_TOKEN is not configured.'
    };
  }
  if (!chatId) {
    return {
      ok: false,
      botConfigured: true,
      chatConfigured: false,
      canPostMessages: false,
      reason: 'MISSING_NOTIFICATION_CHAT_ID',
      message: 'TELEGRAM_NOTIFICATION_CHAT_ID is not configured.'
    };
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const meRes = await fetch(`https://api.telegram.org/bot${botToken}/getMe`, { signal: controller.signal });
    const meData = await meRes.json().catch(() => null);
    clearTimeout(timer);
    if (!meRes.ok || !meData || !meData.ok || !meData.result?.id) {
      return {
        ok: false,
        botConfigured: true,
        chatConfigured: true,
        botValid: false,
        canPostMessages: false,
        reason: 'INVALID_BOT_TOKEN',
        message: redactTelegramSecrets(meData?.description || `Telegram getMe failed (HTTP ${meRes.status})`)
      };
    }

    const chatCtrl = new AbortController();
    const chatTimer = setTimeout(() => chatCtrl.abort(), 5000);
    const chatRes = await fetch(`https://api.telegram.org/bot${botToken}/getChat?chat_id=${encodeURIComponent(chatId)}`, { signal: chatCtrl.signal });
    const chatData = await chatRes.json().catch(() => null);
    clearTimeout(chatTimer);
    if (!chatRes.ok || !chatData || !chatData.ok || !chatData.result) {
      return {
        ok: false,
        botConfigured: true,
        chatConfigured: true,
        botValid: true,
        botUsername: meData.result.username || null,
        chatFound: false,
        canPostMessages: false,
        reason: 'CHAT_NOT_FOUND',
        message: redactTelegramSecrets(chatData?.description || 'Notification channel or chat not found. Ensure TELEGRAM_NOTIFICATION_CHAT_ID is valid and the bot is added to it.')
      };
    }

    const chatType = chatData.result.type || 'unknown';
    if (chatType === 'private') {
      return {
        ok: true,
        botConfigured: true,
        chatConfigured: true,
        botValid: true,
        botUsername: meData.result.username || null,
        chatFound: true,
        chatType,
        botStatus: 'private_chat',
        canPostMessages: true,
        message: 'Bot token and private notification chat verified.'
      };
    }

    const memCtrl = new AbortController();
    const memTimer = setTimeout(() => memCtrl.abort(), 5000);
    const memRes = await fetch(
      `https://api.telegram.org/bot${botToken}/getChatMember?chat_id=${encodeURIComponent(chatId)}&user_id=${encodeURIComponent(String(meData.result.id))}`,
      { signal: memCtrl.signal }
    );
    const memData = await memRes.json().catch(() => null);
    clearTimeout(memTimer);

    if (!memRes.ok || !memData || !memData.ok || !memData.result) {
      return {
        ok: false,
        botConfigured: true,
        chatConfigured: true,
        botValid: true,
        botUsername: meData.result.username || null,
        chatFound: true,
        chatType,
        canPostMessages: false,
        reason: 'BOT_MEMBER_CHECK_FAILED',
        message: redactTelegramSecrets(memData?.description || 'Unable to verify bot permissions in the notification channel. Add the bot as an Administrator.')
      };
    }

    const status = memData.result.status || 'unknown';
    let canPost = false;
    if (chatType === 'channel') {
      canPost = status === 'creator' || (status === 'administrator' && memData.result.can_post_messages !== false);
    } else {
      canPost = status === 'creator' || status === 'administrator' || status === 'member' || (status === 'restricted' && memData.result.can_send_messages === true);
    }

    return {
      ok: canPost,
      botConfigured: true,
      chatConfigured: true,
      botValid: true,
      botUsername: meData.result.username || null,
      chatFound: true,
      chatType,
      chatTitle: chatData.result.title || null,
      botStatus: status,
      canPostMessages: canPost,
      reason: canPost ? null : 'MISSING_CHANNEL_POST_PERMISSION',
      message: canPost
        ? `Bot @${meData.result.username || 'bot'} is authorized to post in ${chatData.result.title || chatType}.`
        : `Bot @${meData.result.username || 'bot'} is "${status}" in ${chatData.result.title || chatType} and lacks permission to post messages. Promote it to Administrator with Post Messages enabled.`
    };
  } catch (err) {
    return {
      ok: false,
      botConfigured: true,
      chatConfigured: true,
      canPostMessages: false,
      reason: err?.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK_ERROR',
      message: 'Failed to connect to Telegram API to verify notification channel.'
    };
  }
}

async function sendTelegramNotification({
  eventTitle,
  requestId,
  userId,
  username,
  firstName,
  amount,
  fee,
  netAmount,
  wallet,
  txid,
  status,
  note,
  category = 'deposits',
  dedupKey = null
}, env) {
  const cfg = await getAppConfig(env);
  if (category === 'deposits' && cfg.telegramNotifications?.deposits === false) {
    return { sent: false, reason: 'DISABLED_BY_SETTINGS' };
  }
  if (category === 'withdrawals' && cfg.telegramNotifications?.withdrawals === false) {
    return { sent: false, reason: 'DISABLED_BY_SETTINGS' };
  }
  if (category === 'admin' && cfg.telegramNotifications?.adminActions === false) {
    return { sent: false, reason: 'DISABLED_BY_SETTINGS' };
  }

  const botToken = resolveTelegramBotToken(env);
  const chatId = resolveNotificationChatId(env);
  if (!botToken || !chatId) {
    const missingReason = !botToken ? 'MISSING_BOT_TOKEN' : 'MISSING_NOTIFICATION_CHAT_ID';
    console.warn('[Telegram Notification Skipped]:', missingReason);
    return { sent: false, reason: missingReason };
  }

  const cleanDedupKey = dedupKey ? String(dedupKey).trim() : '';
  const kv = getKV(env);
  if (cleanDedupKey) {
    if (activeTelegramNotifyInFlight.has(cleanDedupKey) || sentTelegramNotifyKeys.has(cleanDedupKey)) {
      return { sent: false, duplicate: true, reason: 'ALREADY_SENT' };
    }
    if (kv) {
      try {
        const alreadySent = await kv.get(`zenivora:notify:${cleanDedupKey}`);
        if (alreadySent) {
          sentTelegramNotifyKeys.add(cleanDedupKey);
          return { sent: false, duplicate: true, reason: 'ALREADY_SENT' };
        }
      } catch (e) {}
    }
    activeTelegramNotifyInFlight.add(cleanDedupKey);
  }

  const cleanUsername = username ? String(username).replace(/^@/, '').trim() : '';
  const userLabel = cleanUsername
    ? `@${escapeTelegramHtml(cleanUsername)} (<code>${escapeTelegramHtml(userId)}</code>)`
    : (firstName
      ? `${escapeTelegramHtml(firstName)} (<code>${escapeTelegramHtml(userId)}</code>)`
      : `<code>${escapeTelegramHtml(userId)}</code>`);

  const lines = [
    `<b>${escapeTelegramHtml(eventTitle)}</b>`
  ];
  if (requestId) {
    lines.push(`Request ID: <code>${escapeTelegramHtml(requestId)}</code>`);
  }
  lines.push(`User: ${userLabel}`);
  if (amount !== undefined && amount !== null) {
    lines.push(`Amount: <b>$${roundUsd(amount).toFixed(2)} USDT</b>`);
  }
  if (netAmount !== undefined && netAmount !== null && Number(fee) > 0) {
    lines.push(`Net Payout: <b>$${roundUsd(netAmount).toFixed(2)} USDT</b> (Fee: $${roundUsd(fee).toFixed(2)})`);
  }
  if (wallet) {
    lines.push(`Wallet (BEP20): <code>${escapeTelegramHtml(wallet)}</code>`);
  }
  if (txid) {
    lines.push(`TXID: <code>${escapeTelegramHtml(txid)}</code>`);
  }
  if (status) {
    lines.push(`Status: <b>${escapeTelegramHtml(status)}</b>`);
  }
  if (note) {
    lines.push(`Note: ${escapeTelegramHtml(note)}`);
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);
    const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: lines.join('\n'),
        parse_mode: 'HTML',
        disable_web_page_preview: true
      }),
      signal: controller.signal
    });
    clearTimeout(timer);

    const tgData = await res.json().catch(() => null);
    if (!res.ok || !tgData || tgData.ok !== true) {
      const safeDesc = redactTelegramSecrets(tgData?.description || `HTTP ${res.status}`);
      console.warn('[Telegram Notification Failed]:', JSON.stringify({
        category,
        requestId: requestId || null,
        statusCode: res.status,
        error: safeDesc
      }));
      return {
        sent: false,
        reason: 'TELEGRAM_API_ERROR',
        statusCode: res.status,
        error: safeDesc
      };
    }

    if (cleanDedupKey) {
      sentTelegramNotifyKeys.add(cleanDedupKey);
      if (kv) {
        try {
          await kv.put(`zenivora:notify:${cleanDedupKey}`, JSON.stringify({
            sentAt: Date.now(),
            messageId: tgData.result?.message_id || null
          }));
        } catch (e) {}
      }
    }

    return {
      sent: true,
      messageId: tgData.result?.message_id || null
    };
  } catch (err) {
    const safeMsg = redactTelegramSecrets(err?.message || 'Network error');
    console.warn('[Telegram Notification Error]:', JSON.stringify({
      category,
      requestId: requestId || null,
      reason: err?.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK_ERROR',
      error: safeMsg
    }));
    return {
      sent: false,
      reason: err?.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK_ERROR'
    };
  } finally {
    if (cleanDedupKey) {
      activeTelegramNotifyInFlight.delete(cleanDedupKey);
    }
  }
}

const WITHDRAW_SUCCESS_BANNER_BASE64 = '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';
const DEPOSIT_SUCCESS_BANNER_BASE64 = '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';

function base64ToUint8Array(base64Str) {
  const binStr = atob(base64Str);
  const len = binStr.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binStr.charCodeAt(i);
  }
  return bytes;
}

function normalizeChannelLookupTarget(rawInput) {
  let raw = String(rawInput || '@zenivorapay').trim().replace(/^["']+|["']+$/g, '').trim();
  if (!raw) raw = '@zenivorapay';
  const tmeMatch = raw.match(/^(?:https?:\/\/)?(?:www\.)?t\.me\/([A-Za-z0-9_]+)\/?$/i);
  if (tmeMatch && tmeMatch[1]) {
    return `@${tmeMatch[1]}`;
  }
  if (/^-?\d+$/.test(raw)) {
    return raw;
  }
  const cleanHandle = raw.replace(/^@+/, '');
  if (/^[A-Za-z][A-Za-z0-9_]{3,63}$/.test(cleanHandle)) {
    return `@${cleanHandle}`;
  }
  return '';
}

async function resolveTelegramChannelChatInfo(rawChannel, env) {
  const botToken = resolveTelegramBotToken(env);
  if (!botToken) {
    return {
      ok: false,
      status: 503,
      reason: 'MISSING_BOT_TOKEN',
      message: 'TELEGRAM_BOT_TOKEN is not configured.'
    };
  }

  const target = normalizeChannelLookupTarget(rawChannel);
  if (!target) {
    return {
      ok: false,
      status: 400,
      reason: 'INVALID_CHANNEL',
      message: 'Enter a valid public Telegram channel username (e.g. @zenivorapay) or link.'
    };
  }

  try {
    const chatCtrl = new AbortController();
    const chatTimer = setTimeout(() => chatCtrl.abort(), 5000);
    const chatRes = await fetch(
      `https://api.telegram.org/bot${botToken}/getChat?chat_id=${encodeURIComponent(target)}`,
      { signal: chatCtrl.signal }
    );
    const chatData = await chatRes.json().catch(() => null);
    clearTimeout(chatTimer);

    if (!chatRes.ok || !chatData || !chatData.ok || !chatData.result || chatData.result.id === undefined) {
      return {
        ok: false,
        status: 400,
        reason: 'CHAT_RESOLUTION_FAILED',
        message: redactTelegramSecrets(chatData?.description || `Could not resolve chat "${target}". Confirm the channel username is correct.`)
      };
    }

    const numericChatId = String(chatData.result.id);
    const chatType = chatData.result.type || 'unknown';
    const chatTitle = chatData.result.title || null;
    const chatUsername = chatData.result.username ? String(chatData.result.username).replace(/^@/, '') : null;

    let botUsername = null;
    let botStatus = null;
    let canPostMessages = chatType === 'private';

    try {
      const meCtrl = new AbortController();
      const meTimer = setTimeout(() => meCtrl.abort(), 4500);
      const meRes = await fetch(`https://api.telegram.org/bot${botToken}/getMe`, { signal: meCtrl.signal });
      const meData = await meRes.json().catch(() => null);
      clearTimeout(meTimer);

      if (meRes.ok && meData?.ok && meData?.result?.id) {
        botUsername = meData.result.username || null;
        if (chatType !== 'private') {
          const memCtrl = new AbortController();
          const memTimer = setTimeout(() => memCtrl.abort(), 4500);
          const memRes = await fetch(
            `https://api.telegram.org/bot${botToken}/getChatMember?chat_id=${encodeURIComponent(numericChatId)}&user_id=${encodeURIComponent(String(meData.result.id))}`,
            { signal: memCtrl.signal }
          );
          const memData = await memRes.json().catch(() => null);
          clearTimeout(memTimer);
          if (memRes.ok && memData?.ok && memData?.result) {
            botStatus = memData.result.status || 'unknown';
            if (chatType === 'channel') {
              canPostMessages = botStatus === 'creator' || (botStatus === 'administrator' && memData.result.can_post_messages !== false);
            } else {
              canPostMessages = botStatus === 'creator' || botStatus === 'administrator' || botStatus === 'member' || (botStatus === 'restricted' && memData.result.can_send_messages === true);
            }
          }
        }
      }
    } catch (e) {}

    return {
      ok: true,
      status: 200,
      chatId: numericChatId,
      username: chatUsername,
      title: chatTitle,
      type: chatType,
      botUsername,
      botStatus,
      canPostMessages,
      message: `Resolved numeric chat ID ${numericChatId} for ${chatUsername ? '@' + chatUsername : target}.`
    };
  } catch (err) {
    return {
      ok: false,
      status: 502,
      reason: err?.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK_ERROR',
      message: 'Failed to contact Telegram API to resolve channel chat ID.'
    };
  }
}

async function sendWithdrawalSuccessPhotoNotification(updatedRecord, state, env) {
  if (!updatedRecord || updatedRecord.status !== 'Paid') {
    return { sent: false, reason: 'NOT_PAID_STATUS' };
  }

  const cfg = await getAppConfig(env);
  if (cfg.telegramNotifications?.withdrawals === false) {
    return { sent: false, reason: 'DISABLED_BY_SETTINGS' };
  }

  const botToken = resolveTelegramBotToken(env);
  const chatId = resolveNotificationChatId(env);
  if (!botToken || !chatId) {
    const missingReason = !botToken ? 'MISSING_BOT_TOKEN' : 'MISSING_NOTIFICATION_CHAT_ID';
    console.warn('[Telegram Withdraw Photo Skipped]:', missingReason);
    return { sent: false, reason: missingReason };
  }

  const cleanDedupKey = `withdrawal_paid:${String(updatedRecord.id).trim()}`;
  const kv = getKV(env);
  if (activeTelegramNotifyInFlight.has(cleanDedupKey) || sentTelegramNotifyKeys.has(cleanDedupKey)) {
    return { sent: false, duplicate: true, reason: 'ALREADY_SENT' };
  }
  if (kv) {
    try {
      const alreadySent = await kv.get(`zenivora:notify:${cleanDedupKey}`);
      if (alreadySent) {
        sentTelegramNotifyKeys.add(cleanDedupKey);
        return { sent: false, duplicate: true, reason: 'ALREADY_SENT' };
      }
    } catch (e) {}
  }
  activeTelegramNotifyInFlight.add(cleanDedupKey);

  const cleanUsername = state?.username ? String(state.username).replace(/^@/, '').trim() : '';
  const cleanFirstName = state?.firstName ? String(state.firstName).trim() : '';
  const userDisplay = cleanUsername
    ? `@${escapeTelegramHtml(cleanUsername)}`
    : (cleanFirstName ? escapeTelegramHtml(cleanFirstName) : 'Zenivora User');
  const amountStr = roundUsd(updatedRecord.amount).toFixed(2);
  const cleanTxid = updatedRecord.txHash ? String(updatedRecord.txHash).trim() : '';
  const txidDisplay = cleanTxid ? escapeTelegramHtml(cleanTxid) : 'Not provided';

  const caption = [
    '<b>🎉 Withdraw Successful</b>',
    '',
    `👤 User: ${userDisplay}`,
    `💰 Amount: $${amountStr} USDT`,
    `🔗 TXID: ${txidDisplay}`,
    '',
    '━━━━━━━━━━━━━━━━━━',
    '',
    '✅ Payment has been completed successfully.'
  ].join('\n');

  try {
    if (!WITHDRAW_SUCCESS_BANNER_BASE64 || WITHDRAW_SUCCESS_BANNER_BASE64 === '__BANNER_BASE64_PLACEHOLDER__') {
      return { sent: false, reason: 'MISSING_BANNER_ASSET' };
    }
    const imageBytes = base64ToUint8Array(WITHDRAW_SUCCESS_BANNER_BASE64);
    const form = new FormData();
    form.append('chat_id', chatId);
    form.append('photo', new Blob([imageBytes], { type: 'image/jpeg' }), 'withdraw-success-banner.jpg');
    form.append('caption', caption);
    form.append('parse_mode', 'HTML');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    const res = await fetch(`https://api.telegram.org/bot${botToken}/sendPhoto`, {
      method: 'POST',
      body: form,
      signal: controller.signal
    });
    clearTimeout(timer);

    const tgData = await res.json().catch(() => null);
    if (!res.ok || !tgData || tgData.ok !== true) {
      const safeDesc = redactTelegramSecrets(tgData?.description || `HTTP ${res.status}`);
      console.warn('[Telegram Withdraw Photo Failed]:', JSON.stringify({
        withdrawalId: updatedRecord.id,
        statusCode: res.status,
        error: safeDesc
      }));
      return {
        sent: false,
        reason: 'TELEGRAM_API_ERROR',
        statusCode: res.status,
        error: safeDesc
      };
    }

    sentTelegramNotifyKeys.add(cleanDedupKey);
    if (kv) {
      try {
        await kv.put(`zenivora:notify:${cleanDedupKey}`, JSON.stringify({
          sentAt: Date.now(),
          messageId: tgData.result?.message_id || null
        }));
      } catch (e) {}
    }

    return {
      sent: true,
      messageId: tgData.result?.message_id || null
    };
  } catch (err) {
    const safeMsg = redactTelegramSecrets(err?.message || 'Network error');
    console.warn('[Telegram Withdraw Photo Error]:', JSON.stringify({
      withdrawalId: updatedRecord.id,
      reason: err?.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK_ERROR',
      error: safeMsg
    }));
    return {
      sent: false,
      reason: err?.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK_ERROR'
    };
  } finally {
    activeTelegramNotifyInFlight.delete(cleanDedupKey);
  }
}

async function sendDepositSuccessNotification(updatedRecord, state, env) {
  if (!updatedRecord || !updatedRecord.credited) {
    return { sent: false, reason: 'NOT_CREDITED' };
  }

  const cfg = await getAppConfig(env);
  if (cfg.telegramNotifications?.deposits === false) {
    return { sent: false, reason: 'DISABLED_BY_SETTINGS' };
  }

  const botToken = resolveTelegramBotToken(env);
  const chatId = resolveNotificationChatId(env);
  if (!botToken || !chatId) {
    const missingReason = !botToken ? 'MISSING_BOT_TOKEN' : 'MISSING_NOTIFICATION_CHAT_ID';
    console.warn('[Telegram Deposit Success Skipped]:', missingReason);
    return { sent: false, reason: missingReason };
  }

  const cleanIdKey = `deposit_approved:${String(updatedRecord.id).trim()}`;
  const cleanTxKey = updatedRecord.txid ? `deposit_approved_tx:${String(updatedRecord.txid).trim().toLowerCase()}` : '';
  const dedupKeys = cleanTxKey ? [cleanIdKey, cleanTxKey] : [cleanIdKey];
  const kv = getKV(env);

  for (const key of dedupKeys) {
    if (activeTelegramNotifyInFlight.has(key) || sentTelegramNotifyKeys.has(key)) {
      return { sent: false, duplicate: true, reason: 'ALREADY_SENT' };
    }
    if (kv) {
      try {
        const alreadySent = await kv.get(`zenivora:notify:${key}`);
        if (alreadySent) {
          sentTelegramNotifyKeys.add(key);
          return { sent: false, duplicate: true, reason: 'ALREADY_SENT' };
        }
      } catch (e) {}
    }
  }
  dedupKeys.forEach(k => activeTelegramNotifyInFlight.add(k));

  const cleanUsername = state?.username ? String(state.username).replace(/^@/, '').trim() : '';
  const cleanFirstName = state?.firstName ? String(state.firstName).trim() : '';
  const userDisplay = cleanUsername
    ? `@${escapeTelegramHtml(cleanUsername)}`
    : (cleanFirstName ? escapeTelegramHtml(cleanFirstName) : 'Zenivora User');
  const amountStr = roundUsd(updatedRecord.verifiedAmount ?? updatedRecord.amount).toFixed(2);
  const cleanTxid = updatedRecord.txid ? String(updatedRecord.txid).trim() : '';
  const txidDisplay = cleanTxid ? escapeTelegramHtml(cleanTxid) : 'Not provided';

  const caption = [
    '<b>🎉 Deposit Successful</b>',
    '',
    `👤 User: ${userDisplay}`,
    `💰 Amount: $${amountStr} USDT`,
    `🔗 TXID: ${txidDisplay}`,
    '',
    '━━━━━━━━━━━━━━━━━━',
    '',
    '✅ Deposit has been completed successfully.'
  ].join('\n');

  try {
    if (!DEPOSIT_SUCCESS_BANNER_BASE64 || DEPOSIT_SUCCESS_BANNER_BASE64 === '__DEPOSIT_BANNER_BASE64_PLACEHOLDER__') {
      return { sent: false, reason: 'MISSING_BANNER_ASSET' };
    }
    const imageBytes = base64ToUint8Array(DEPOSIT_SUCCESS_BANNER_BASE64);
    const form = new FormData();
    form.append('chat_id', chatId);
    form.append('photo', new Blob([imageBytes], { type: 'image/jpeg' }), 'deposit-success-banner.jpg');
    form.append('caption', caption);
    form.append('parse_mode', 'HTML');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    const res = await fetch(`https://api.telegram.org/bot${botToken}/sendPhoto`, {
      method: 'POST',
      body: form,
      signal: controller.signal
    });
    clearTimeout(timer);

    const tgData = await res.json().catch(() => null);
    if (!res.ok || !tgData || tgData.ok !== true) {
      const safeDesc = redactTelegramSecrets(tgData?.description || `HTTP ${res.status}`);
      console.warn('[Telegram Deposit Photo Failed]:', JSON.stringify({
        depositId: updatedRecord.id,
        statusCode: res.status,
        error: safeDesc
      }));
      return {
        sent: false,
        reason: 'TELEGRAM_API_ERROR',
        statusCode: res.status,
        error: safeDesc
      };
    }

    const receiptPayload = JSON.stringify({
      sentAt: Date.now(),
      messageId: tgData.result?.message_id || null
    });
    for (const key of dedupKeys) {
      sentTelegramNotifyKeys.add(key);
      if (kv) {
        try {
          await kv.put(`zenivora:notify:${key}`, receiptPayload);
        } catch (e) {}
      }
    }

    return {
      sent: true,
      messageId: tgData.result?.message_id || null
    };
  } catch (err) {
    const safeMsg = redactTelegramSecrets(err?.message || 'Network error');
    console.warn('[Telegram Deposit Photo Error]:', JSON.stringify({
      depositId: updatedRecord.id,
      reason: err?.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK_ERROR',
      error: safeMsg
    }));
    return {
      sent: false,
      reason: err?.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK_ERROR'
    };
  } finally {
    dedupKeys.forEach(k => activeTelegramNotifyInFlight.delete(k));
  }
}

async function verifyBscUsdtDepositOnChain(txid, expectedAmount, env, expectedDepositAddress = SHARED_DEPOSIT_ADDRESS) {
  const rpcUrl = String(env?.BSC_RPC_URL || DEFAULT_BSC_RPC_URL).trim();
  const parsedMinConf = parseInt(env?.BSC_MIN_CONFIRMATIONS, 10);
  const minConfirmations = Math.max(1, Number.isFinite(parsedMinConf) ? parsedMinConf : DEFAULT_BSC_MIN_CONFIRMATIONS);

  async function rpcCall(method, params) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(rpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: controller.signal
      });
      if (!res.ok) {
        throw new Error(`RPC HTTP ${res.status}`);
      }
      const data = await res.json();
      if (data.error) {
        throw new Error(data.error.message || 'BSC RPC error');
      }
      return data.result;
    } finally {
      clearTimeout(timer);
    }
  }

  let receipt;
  let latestBlockHex;
  try {
    [receipt, latestBlockHex] = await Promise.all([
      rpcCall('eth_getTransactionReceipt', [txid]),
      rpcCall('eth_blockNumber', [])
    ]);
  } catch (err) {
    return {
      ok: false,
      status: 502,
      error: 'BSC_RPC_ERROR',
      message: `Unable to verify transaction on BNB Smart Chain: ${err.message}`
    };
  }

  if (!receipt) {
    return {
      ok: false,
      status: 400,
      error: 'TX_NOT_FOUND',
      message: 'Transaction not found on BNB Smart Chain yet. Please wait for confirmation and retry.'
    };
  }

  if (String(receipt.status || '').toLowerCase() !== '0x1') {
    return {
      ok: false,
      status: 400,
      error: 'TX_FAILED',
      message: 'Transaction failed on BNB Smart Chain.'
    };
  }

  const txBlock = parseInt(receipt.blockNumber, 16);
  const latestBlock = parseInt(latestBlockHex, 16);
  const confirmations = Number.isFinite(txBlock) && Number.isFinite(latestBlock)
    ? Math.max(0, latestBlock - txBlock + 1)
    : 0;

  if (confirmations < minConfirmations) {
    return {
      ok: false,
      status: 400,
      error: 'INSUFFICIENT_CONFIRMATIONS',
      message: `Transaction only has ${confirmations} confirmation(s); ${minConfirmations} required.`
    };
  }

  const targetAddrLower = String(expectedDepositAddress || SHARED_DEPOSIT_ADDRESS).toLowerCase();
  const logs = Array.isArray(receipt.logs) ? receipt.logs : [];
  let transferredWei = 0n;
  let fromAddress = null;
  let matchedLogs = 0;

  for (const log of logs) {
    if (!log || typeof log !== 'object') continue;
    const contractAddr = String(log.address || '').toLowerCase();
    const topics = Array.isArray(log.topics) ? log.topics : [];
    const topic0 = String(topics[0] || '').toLowerCase();
    if (contractAddr !== BSC_USDT_CONTRACT || topic0 !== ERC20_TRANSFER_TOPIC || topics.length < 3) {
      continue;
    }
    const toTopic = String(topics[2] || '').toLowerCase();
    if (toTopic.length < 42) continue;
    const recipient = '0x' + toTopic.slice(-40);
    if (recipient !== targetAddrLower) {
      continue;
    }
    try {
      const valueWei = BigInt(log.data || '0x0');
      transferredWei += valueWei;
      matchedLogs += 1;
      if (!fromAddress && topics[1] && String(topics[1]).length >= 42) {
        fromAddress = '0x' + String(topics[1]).slice(-40).toLowerCase();
      }
    } catch (e) {}
  }

  if (matchedLogs === 0 || transferredWei <= 0n) {
    return {
      ok: false,
      status: 400,
      error: 'INVALID_TRANSFER',
      message: `No USDT (BEP20) transfer to ${expectedDepositAddress} found in this transaction.`
    };
  }

  const expectedCents = BigInt(Math.round(roundUsd(expectedAmount) * 100));
  const expectedWei = expectedCents * 10000000000000000n;
  const actualUsdtStr = formatUsdtFromWei(transferredWei);

  if (transferredWei !== expectedWei) {
    return {
      ok: false,
      status: 400,
      error: 'AMOUNT_MISMATCH',
      message: `On-chain USDT amount ($${actualUsdtStr}) does not match submitted amount ($${roundUsd(expectedAmount).toFixed(2)}).`
    };
  }

  return {
    ok: true,
    confirmations,
    blockNumber: txBlock,
    fromAddress,
    verifiedAmount: roundUsd(expectedAmount)
  };
}

function safeTimingEqual(a, b) {
  const strA = String(a || '');
  const strB = String(b || '');
  if (strA.length !== strB.length || strA.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < strA.length; i++) {
    diff |= strA.charCodeAt(i) ^ strB.charCodeAt(i);
  }
  return diff === 0;
}

function getConfiguredAdminIds(env) {
  const rawIds = env?.ADMIN_TELEGRAM_IDS ?? env?.ADMIN_TELEGRAM_ID ?? '';
  return String(rawIds)
    .split(/[\s,;'"\[\]{}]+/)
    .map(s => cleanUserIdStr(s))
    .filter(s => /^\d+$/.test(s));
}

async function hmacSha256Bytes(keyBytes, messageStr) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    typeof keyBytes === 'string' ? enc.encode(keyBytes) : keyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(messageStr));
  return new Uint8Array(sig);
}

function bytesToHex(bytes) {
  return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function verifyTelegramInitData(initDataRaw, botToken) {
  const raw = String(initDataRaw || '').trim();
  const token = String(botToken || '').trim();
  if (!raw || !token) return { ok: false, reason: 'MISSING_INIT_DATA_OR_TOKEN' };

  try {
    const params = new URLSearchParams(raw);
    const hash = params.get('hash');
    if (!hash || !/^[a-fA-F0-9]{64}$/.test(hash)) {
      return { ok: false, reason: 'INVALID_HASH_FORMAT' };
    }

    const authDate = parseInt(params.get('auth_date') || '0', 10);
    const nowSec = Math.floor(Date.now() / 1000);
    if (!Number.isFinite(authDate) || authDate <= 0 || (nowSec - authDate) > 86400) {
      return { ok: false, reason: 'EXPIRED_INIT_DATA' };
    }

    const pairs = [];
    params.forEach((value, key) => {
      if (key !== 'hash') pairs.push(`${key}=${value}`);
    });
    pairs.sort();
    const dataCheckString = pairs.join('\n');

    const secretKey = await hmacSha256Bytes('WebAppData', token);
    const computedBytes = await hmacSha256Bytes(secretKey, dataCheckString);
    const computedHash = bytesToHex(computedBytes);

    if (!safeTimingEqual(computedHash.toLowerCase(), hash.toLowerCase())) {
      return { ok: false, reason: 'HASH_MISMATCH' };
    }

    const userRaw = params.get('user');
    const user = userRaw ? JSON.parse(userRaw) : null;
    const uid = user && user.id ? cleanUserIdStr(user.id) : '';
    if (!uid || !/^\d+$/.test(uid)) {
      return { ok: false, reason: 'MISSING_TELEGRAM_USER' };
    }

    return {
      ok: true,
      userId: uid,
      username: user.username ? String(user.username).replace(/^@/, '') : null,
      firstName: user.first_name ? String(user.first_name) : null
    };
  } catch (err) {
    return { ok: false, reason: 'INIT_DATA_PARSE_ERROR' };
  }
}

async function verifyAdminRequest(request, env) {
  const configuredSecret = String(env?.ADMIN_SECRET || '').trim();
  const botToken = String(env?.TELEGRAM_BOT_TOKEN || env?.BOT_TOKEN || '').trim().replace(/^["']+|["']+$/g, '');
  const adminIds = getConfiguredAdminIds(env);

  if (!configuredSecret && !(botToken && adminIds.length > 0)) {
    return {
      ok: false,
      status: 503,
      error: 'ADMIN_NOT_CONFIGURED',
      message: 'Neither ADMIN_SECRET nor ADMIN_TELEGRAM_IDS is configured on the Worker.',
      telegramCheckReason: !botToken ? 'MISSING_BOT_TOKEN' : 'MISSING_ADMIN_IDS'
    };
  }

  const initDataHeader = request.headers.get('X-Telegram-Init-Data') || request.headers.get('x-telegram-init-data');
  let verifiedTgUser = null;
  let telegramCheckReason = initDataHeader ? 'OK' : 'NO_INIT_DATA';
  if (initDataHeader) {
    if (!botToken) {
      telegramCheckReason = 'MISSING_BOT_TOKEN';
    } else {
      const tgCheck = await verifyTelegramInitData(initDataHeader, botToken);
      if (tgCheck.ok) {
        verifiedTgUser = tgCheck;
        if (adminIds.length === 0) {
          telegramCheckReason = 'MISSING_ADMIN_IDS';
        } else if (adminIds.includes(tgCheck.userId)) {
          return {
            ok: true,
            adminId: tgCheck.userId,
            username: tgCheck.username || null,
            authMethod: 'telegram_init_data'
          };
        } else {
          telegramCheckReason = 'NOT_IN_ADMIN_IDS';
        }
      } else {
        telegramCheckReason = tgCheck.reason || 'INVALID_INIT_DATA';
      }
    }
  }

  const headerSecret = request.headers.get('X-Admin-Secret') || request.headers.get('x-admin-secret');
  const authHeader = request.headers.get('Authorization') || request.headers.get('authorization') || '';
  const bearerSecret = authHeader.toLowerCase().startsWith('bearer ')
    ? authHeader.slice(7).trim()
    : '';
  const providedSecret = String(headerSecret || bearerSecret || '').trim();

  if (configuredSecret && providedSecret && safeTimingEqual(providedSecret, configuredSecret)) {
    return {
      ok: true,
      adminId: verifiedTgUser ? verifiedTgUser.userId : 'admin_secret',
      username: verifiedTgUser?.username || null,
      authMethod: 'admin_secret'
    };
  }

  if (verifiedTgUser && adminIds.length > 0 && !adminIds.includes(verifiedTgUser.userId)) {
    return {
      ok: false,
      status: 403,
      error: 'FORBIDDEN_ADMIN',
      message: 'Your Telegram account is not listed in ADMIN_TELEGRAM_IDS.',
      telegramCheckReason: 'NOT_IN_ADMIN_IDS'
    };
  }

  return {
    ok: false,
    status: 401,
    error: 'UNAUTHORIZED',
    message: 'Invalid or missing admin credentials.',
    telegramCheckReason
  };
}

async function getGlobalWithdrawals(env) {
  const kv = getKV(env);
  if (!kv) throw new Error('KV_NOT_BOUND: Cloudflare KV binding ZENIVORA_KV is unavailable.');
  const raw = await kv.get(WITHDRAWAL_INDEX_KEY);
  if (!raw) return [];
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return normalizeWithdrawals(parsed);
}

async function saveWithdrawalRecord(record, env) {
  const kv = getKV(env);
  if (!kv) throw new Error('KV_NOT_BOUND: Cloudflare KV binding ZENIVORA_KV is unavailable.');
  await kv.put(`zenivora:withdrawal:${record.id}`, JSON.stringify(record));
  const list = await getGlobalWithdrawals(env);
  const idx = list.findIndex(item => item.id === record.id);
  if (idx >= 0) {
    list[idx] = record;
  } else {
    list.unshift(record);
  }
  await kv.put(WITHDRAWAL_INDEX_KEY, JSON.stringify(list));
}

async function getGlobalDeposits(env) {
  const kv = getKV(env);
  if (!kv) throw new Error('KV_NOT_BOUND: Cloudflare KV binding ZENIVORA_KV is unavailable.');
  const raw = await kv.get(DEPOSIT_INDEX_KEY);
  if (!raw) return [];
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return normalizeDeposits(parsed);
}

async function saveDepositRecord(record, env) {
  const kv = getKV(env);
  if (!kv) throw new Error('KV_NOT_BOUND: Cloudflare KV binding ZENIVORA_KV is unavailable.');
  await kv.put(`zenivora:deposit:${record.id}`, JSON.stringify(record));
  if (record.txid) {
    await kv.put(`zenivora:deposit:tx:${record.txid.toLowerCase()}`, record.id);
  }
  const list = await getGlobalDeposits(env);
  const idx = list.findIndex(item => item.id === record.id);
  if (idx >= 0) {
    list[idx] = record;
  } else {
    list.unshift(record);
  }
  await kv.put(DEPOSIT_INDEX_KEY, JSON.stringify(list));

  const lockedItems = list
    .filter(item => item.status === 'Locked (120h)' && item.credited && !item.unlocked && item.unlockAt)
    .map(item => ({ id: item.id, userId: item.userId, unlockAt: item.unlockAt }));
  await kv.put(DEPOSIT_LOCKED_INDEX_KEY, JSON.stringify(lockedItems));
}

async function unlockMatureDepositsForUser(state, env, now = Date.now()) {
  if (!state || !Array.isArray(state.deposits) || state.deposits.length === 0) {
    return false;
  }
  const kv = getKV(env);
  if (!kv) return false;

  let changed = false;
  for (let i = 0; i < state.deposits.length; i++) {
    const dep = state.deposits[i];
    if (
      dep.status === 'Locked (120h)' &&
      dep.credited === true &&
      dep.unlocked !== true &&
      dep.unlockAt &&
      now >= dep.unlockAt
    ) {
      if (activeDepositUnlockLocks.has(dep.id)) continue;
      activeDepositUnlockLocks.add(dep.id);
      try {
        const unlockAmount = roundUsd(dep.verifiedAmount ?? dep.amount);
        if (!(unlockAmount > 0)) continue;

        const unlockGuardKey = `zenivora:deposit:unlocked:${dep.id}`;
        const alreadyUnlocked = await kv.get(unlockGuardKey);
        if (alreadyUnlocked) continue;

        const updatedDep = {
          ...dep,
          status: 'Completed',
          unlocked: true,
          unlockedAt: now,
          updatedAt: now
        };

        await kv.put(unlockGuardKey, JSON.stringify({
          depositId: dep.id,
          userId: state.userId,
          amount: unlockAmount,
          unlockedAt: now
        }));

        state.deposits[i] = updatedDep;
        state.lockedBalance = roundUsd(Math.max(0, (state.lockedBalance || 0) - unlockAmount));
        state.balance = roundUsd((state.balance || 0) + unlockAmount);

        await saveDepositRecord(updatedDep, env);
        changed = true;
      } finally {
        activeDepositUnlockLocks.delete(dep.id);
      }
    }
  }

  if (changed) {
    await saveUserState(state.userId, state, env);
  }
  return changed;
}

async function processMatureDeposits(env, now = Date.now()) {
  const kv = getKV(env);
  if (!kv) return 0;

  let candidates = [];
  const rawLocked = await kv.get(DEPOSIT_LOCKED_INDEX_KEY);
  if (rawLocked) {
    try {
      const parsed = typeof rawLocked === 'string' ? JSON.parse(rawLocked) : rawLocked;
      if (Array.isArray(parsed)) {
        candidates = parsed;
      }
    } catch (e) {}
  } else {
    const all = await getGlobalDeposits(env);
    candidates = all
      .filter(d => d.status === 'Locked (120h)' && d.credited && !d.unlocked && d.unlockAt)
      .map(d => ({ id: d.id, userId: d.userId, unlockAt: d.unlockAt }));
  }

  const mature = candidates.filter(c => c && c.userId && c.unlockAt && now >= Number(c.unlockAt));
  const seenUsers = new Set();
  let unlockedUsers = 0;

  for (const item of mature) {
    if (seenUsers.has(item.userId)) continue;
    seenUsers.add(item.userId);
    try {
      const state = await getUserState(item.userId, env);
      if (await unlockMatureDepositsForUser(state, env, now)) {
        unlockedUsers += 1;
      }
    } catch (e) {}
  }
  return unlockedUsers;
}

function getFreeMiningTiming(state, now = Date.now()) {
  const lastClaimAt = (typeof state.lastFreeMiningClaimAt === 'number' && state.lastFreeMiningClaimAt > 0)
    ? state.lastFreeMiningClaimAt
    : null;
  const nextClaimAt = lastClaimAt
    ? (lastClaimAt + FREE_MINING_COOLDOWN_MS)
    : ((typeof state.nextFreeMiningClaimAt === 'number' && state.nextFreeMiningClaimAt > 0)
      ? state.nextFreeMiningClaimAt
      : null);
  const remainingMs = nextClaimAt ? Math.max(0, nextClaimAt - now) : 0;
  const remainingSeconds = remainingMs > 0 ? Math.ceil(remainingMs / 1000) : 0;
  return {
    nextFreeMiningClaimAt: nextClaimAt,
    lastFreeMiningClaimAt: lastClaimAt,
    remainingSeconds,
    canClaim: remainingSeconds === 0,
    serverTime: now
  };
}

function hydrateUserState(rawState, cleanId) {
  const data = rawState && typeof rawState === 'object' ? rawState : {};
  const claimedTasks = Array.isArray(data.claimedTasks) ? [...data.claimedTasks] : [];
  const tasks = data.tasks && typeof data.tasks === 'object' ? { ...data.tasks } : {};
  if (!tasks.task_channel) tasks.task_channel = { verified: false, claimed: false };
  if (!tasks.task_group) tasks.task_group = { verified: false, claimed: false };
  Object.keys(tasks).forEach(tId => {
    if (tasks[tId]?.claimed && !claimedTasks.includes(tId)) {
      claimedTasks.push(tId);
    }
  });

  const rewardHistory = Array.isArray(data.rewardHistory) ? data.rewardHistory : [];
  const computedMining = rewardHistory
    .filter(r => r && (r.type === 'free_mining' || r.taskId === 'free_mining'))
    .reduce((acc, r) => acc + (Number(r.amount) || 0), 0);

  return {
    userId: cleanId,
    username: data.username ? String(data.username).replace(/^@/, '') : null,
    firstName: data.firstName ? String(data.firstName) : null,
    status: data.status === 'suspended' ? 'suspended' : 'active',
    miningDisabled: Boolean(data.miningDisabled),
    balance: roundUsd(typeof data.balance === 'number' ? data.balance : (parseFloat(data.balance) || 0.00)),
    lockedBalance: roundUsd(typeof data.lockedBalance === 'number' ? data.lockedBalance : (parseFloat(data.lockedBalance) || 0.00)),
    reservedBalance: roundUsd(typeof data.reservedBalance === 'number' ? data.reservedBalance : (parseFloat(data.reservedBalance) || 0.00)),
    totalEarned: roundUsd(typeof data.totalEarned === 'number' ? data.totalEarned : (parseFloat(data.totalEarned) || 0.00)),
    miningEarnings: roundUsd(typeof data.miningEarnings === 'number' ? data.miningEarnings : computedMining),
    referralEarnings: roundUsd(typeof data.referralEarnings === 'number' ? data.referralEarnings : 0.00),
    totalReferrals: typeof data.totalReferrals === 'number' ? data.totalReferrals : (parseInt(data.totalReferrals, 10) || 0),
    miningPower: typeof data.miningPower === 'number' ? data.miningPower : (parseFloat(data.miningPower) || 0.00),
    wallet: data.wallet || null,
    createdAt: Number(data.createdAt || data.created_at) || Date.now(),
    nextFreeMiningClaimAt: typeof data.nextFreeMiningClaimAt === 'number' ? data.nextFreeMiningClaimAt : null,
    lastFreeMiningClaimAt: typeof data.lastFreeMiningClaimAt === 'number' ? data.lastFreeMiningClaimAt : null,
    claimedTasks,
    rewardHistory,
    balanceAdjustments: Array.isArray(data.balanceAdjustments) ? data.balanceAdjustments : [],
    redeemedGiftCodes: Array.isArray(data.redeemedGiftCodes) ? data.redeemedGiftCodes : [],
    withdrawals: normalizeWithdrawals(data.withdrawals),
    deposits: normalizeDeposits(data.deposits),
    referralData: data.referralData || { referredBy: null, referrals: [] },
    tasks
  };
}

async function ensureUserInIndex(cleanId, kv) {
  try {
    const rawIdx = await kv.get(USER_INDEX_KEY);
    const list = rawIdx ? (typeof rawIdx === 'string' ? JSON.parse(rawIdx) : rawIdx) : [];
    const arr = Array.isArray(list) ? list : [];
    if (!arr.includes(cleanId)) {
      arr.push(cleanId);
      await kv.put(USER_INDEX_KEY, JSON.stringify(arr));
    }
  } catch (e) {}
}

async function getUserState(userId, env, createIfMissing = false) {
  const cleanId = cleanUserIdStr(userId);
  if (!cleanId || cleanId === 'anonymous' || cleanId === 'undefined' || cleanId === 'null') {
    throw new Error('INVALID_USER_ID: A valid Telegram user ID is required.');
  }

  const kvKey = getCanonicalUserKey(cleanId);
  const kv = getKV(env);
  if (!kv) {
    throw new Error('KV_NOT_BOUND: Cloudflare KV binding ZENIVORA_KV is unavailable.');
  }

  let raw;
  try {
    raw = await kv.get(kvKey);
  } catch (err) {
    throw new Error(`KV_READ_ERROR: Failed to read persistent user data from KV: ${err.message}`);
  }

  if (!raw) {
    const fresh = hydrateUserState({}, cleanId);
    if (createIfMissing) {
      await kv.put(kvKey, JSON.stringify(fresh));
      await ensureUserInIndex(cleanId, kv);
    }
    return fresh;
  }

  const data = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!data || typeof data !== 'object') {
    throw new Error('KV_DATA_INVALID: Unexpected data structure in KV.');
  }

  return hydrateUserState(data, cleanId);
}

async function saveUserState(userId, state, env) {
  const cleanId = cleanUserIdStr(userId);
  if (!cleanId || cleanId === 'anonymous' || cleanId === 'undefined' || cleanId === 'null') {
    throw new Error('INVALID_USER_ID: A valid Telegram user ID is required.');
  }

  const kvKey = getCanonicalUserKey(cleanId);
  const kv = getKV(env);
  if (!kv) {
    throw new Error('KV_NOT_BOUND: Cloudflare KV binding ZENIVORA_KV is unavailable.');
  }

  const normalized = hydrateUserState(state, cleanId);
  await kv.put(kvKey, JSON.stringify(normalized));
  await ensureUserInIndex(cleanId, kv);
  return normalized;
}

async function listAllUsersFromKV(env) {
  const kv = getKV(env);
  if (!kv) throw new Error('KV_NOT_BOUND');

  const idsSet = new Set();
  try {
    const rawIdx = await kv.get(USER_INDEX_KEY);
    if (rawIdx) {
      const parsed = typeof rawIdx === 'string' ? JSON.parse(rawIdx) : rawIdx;
      if (Array.isArray(parsed)) {
        parsed.forEach(id => {
          const clean = cleanUserIdStr(id);
          if (clean) idsSet.add(clean);
        });
      }
    }
  } catch (e) {}

  try {
    let cursor;
    for (let page = 0; page < 10; page++) {
      const res = await kv.list({ prefix: 'zenivora:user:', cursor, limit: 1000 });
      const keys = Array.isArray(res?.keys) ? res.keys : [];
      keys.forEach(k => {
        if (k && k.name && k.name.startsWith('zenivora:user:')) {
          const clean = cleanUserIdStr(k.name.slice('zenivora:user:'.length));
          if (clean) idsSet.add(clean);
        }
      });
      if (!res || res.list_complete || !res.cursor) break;
      cursor = res.cursor;
    }
  } catch (e) {}

  const ids = Array.from(idsSet);
  const users = [];
  const batchSize = 25;
  for (let i = 0; i < ids.length; i += batchSize) {
    const slice = ids.slice(i, i + batchSize);
    const loaded = await Promise.all(
      slice.map(async uid => {
        try {
          const raw = await kv.get(getCanonicalUserKey(uid));
          if (!raw) return null;
          const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
          return hydrateUserState(parsed, uid);
        } catch (e) {
          return null;
        }
      })
    );
    loaded.forEach(u => { if (u) users.push(u); });
  }

  return users.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

async function syncUserProfileFromRequest(request, state, env, bodyInitData) {
  const initDataHeader = request.headers.get('X-Telegram-Init-Data') || request.headers.get('x-telegram-init-data') || bodyInitData;
  const botToken = String(env?.TELEGRAM_BOT_TOKEN || env?.BOT_TOKEN || '').trim();
  if (!initDataHeader || !botToken) return false;
  const tg = await verifyTelegramInitData(initDataHeader, botToken);
  if (!tg.ok || tg.userId !== state.userId) return false;
  let changed = false;
  if (tg.username && tg.username !== state.username) {
    state.username = tg.username;
    changed = true;
  }
  if (tg.firstName && tg.firstName !== state.firstName) {
    state.firstName = tg.firstName;
    changed = true;
  }
  if (changed) {
    await saveUserState(state.userId, state, env);
  }
  return changed;
}

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Requested-With, X-Admin-Secret, X-Telegram-Init-Data',
  'Content-Type': 'application/json'
};

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: corsHeaders
  });
}

function authFailResponse(auth) {
  return jsonResponse({
    ok: false,
    success: false,
    error: auth.error,
    message: auth.message
  }, auth.status);
}

async function verifyTelegramMembershipWithBot(channelUsername, userId, botToken) {
  if (!botToken) {
    return {
      status: 'CONFIG_ERROR',
      error: 'CONFIG_ERROR',
      message: 'Worker secret TELEGRAM_BOT_TOKEN is not configured.'
    };
  }

  const cleanUserId = cleanUserIdStr(userId);
  if (!cleanUserId || !/^\d+$/.test(cleanUserId)) {
    return {
      status: 'INVALID_USER',
      error: 'INVALID_USER',
      message: 'Valid Telegram numeric user ID is required for verification.'
    };
  }

  const targetChat = channelUsername.startsWith('@') || channelUsername.startsWith('-')
    ? channelUsername
    : `@${channelUsername}`;

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);

    const url = `https://api.telegram.org/bot${botToken}/getChatMember?chat_id=${encodeURIComponent(targetChat)}&user_id=${encodeURIComponent(cleanUserId)}`;
    const response = await fetch(url, { signal: controller.signal });
    clearTimeout(timeout);

    let data;
    try {
      data = await response.json();
    } catch (parseError) {
      return {
        status: 'TELEGRAM_ERROR',
        error: 'TELEGRAM_ERROR',
        message: 'Telegram verification failed: Invalid response from Telegram',
        details: `HTTP ${response.status}`
      };
    }

    if (data.ok && data.result) {
      const memberStatus = data.result.status;
      const validStatuses = ['creator', 'administrator', 'member', 'restricted'];
      if (validStatuses.includes(memberStatus)) {
        return { status: 'SUCCESS', joined: true };
      } else {
        return {
          status: 'NOT_JOINED',
          joined: false,
          error: 'NOT_JOINED',
          message: 'Please join the Telegram channel first.'
        };
      }
    } else {
      const description = (data.description || '').toLowerCase();
      if (description.includes('user not found') || description.includes('participant') || description.includes('not a member')) {
        return {
          status: 'NOT_JOINED',
          joined: false,
          error: 'NOT_JOINED',
          message: 'Please join the Telegram channel first.'
        };
      }

      const safeDesc = (data.description || 'Unknown Telegram API error').replace(/bot\d+:[a-zA-Z0-9_-]+/gi, 'bot[REDACTED]');
      return {
        status: 'TELEGRAM_ERROR',
        error: 'TELEGRAM_ERROR',
        message: 'Telegram verification failed',
        details: safeDesc
      };
    }
  } catch (err) {
    if (err.name === 'AbortError') {
      return {
        status: 'TELEGRAM_ERROR',
        error: 'TIMEOUT',
        message: 'Telegram API request timed out. Please try again.',
        details: 'Connection to Telegram API timed out after 8s'
      };
    }
    return {
      status: 'TELEGRAM_ERROR',
      error: 'NETWORK_ERROR',
      message: 'Failed to connect to Telegram API. Please try again.',
      details: err.message || 'Network error'
    };
  }
}

async function buildPublicAppConfigPayload(env) {
  const cfg = await getAppConfig(env);
  const tasks = (await getTasksConfig(env)).filter(t => t.enabled);
  const announcement = getActiveAnnouncement(cfg);
  return {
    ok: true,
    success: true,
    maintenanceMode: Boolean(cfg.maintenanceMode),
    maintenanceMessage: cfg.maintenanceMessage,
    minDeposit: cfg.minDeposit,
    minWithdrawal: cfg.minWithdrawal,
    withdrawalFee: cfg.withdrawalFee,
    depositAddress: cfg.depositAddress,
    payoutChannelUrl: cfg.payoutChannelUrl,
    supportUrl: cfg.supportUrl,
    miningEnabled: Boolean(cfg.miningEnabled),
    freeMiningReward: cfg.freeMiningReward,
    miningTiers: cfg.miningTiers.filter(t => t.enabled),
    referralRates: cfg.referralRates,
    announcement,
    tasks,
    serverTime: Date.now()
  };
}

async function resolveTaskDefinition(rawKey, env) {
  const key = String(rawKey || '').trim();
  const aliasMap = { '1': 'task_channel', '2': 'task_group' };
  const resolvedId = aliasMap[key] || key || 'task_channel';
  const tasks = await getTasksConfig(env);
  return tasks.find(t => t.id === resolvedId) || null;
}

export default {
  async fetch(request, env, ctx) {
    try {
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: corsHeaders });
      }

      const url = new URL(request.url);
      const pathname = url.pathname.replace(/\/$/, '') || '/';

      // Serve withdrawal success banner asset
      if (pathname === '/assets/withdraw-success-banner.jpg' && request.method === 'GET') {
        if (!WITHDRAW_SUCCESS_BANNER_BASE64 || WITHDRAW_SUCCESS_BANNER_BASE64 === '__BANNER_BASE64_PLACEHOLDER__') {
          return jsonResponse({ ok: false, error: 'ASSET_NOT_FOUND' }, 404);
        }
        return new Response(base64ToUint8Array(WITHDRAW_SUCCESS_BANNER_BASE64), {
          status: 200,
          headers: {
            'Access-Control-Allow-Origin': '*',
            'Content-Type': 'image/jpeg',
            'Cache-Control': 'public, max-age=86400'
          }
        });
      }

      // Serve deposit success banner asset
      if (pathname === '/assets/deposit-success-banner.jpg' && request.method === 'GET') {
        if (!DEPOSIT_SUCCESS_BANNER_BASE64 || DEPOSIT_SUCCESS_BANNER_BASE64 === '__DEPOSIT_BANNER_BASE64_PLACEHOLDER__') {
          return jsonResponse({ ok: false, error: 'ASSET_NOT_FOUND' }, 404);
        }
        return new Response(base64ToUint8Array(DEPOSIT_SUCCESS_BANNER_BASE64), {
          status: 200,
          headers: {
            'Access-Control-Allow-Origin': '*',
            'Content-Type': 'image/jpeg',
            'Cache-Control': 'public, max-age=86400'
          }
        });
      }

      // 1. GET /api/app/config
      if (pathname === '/api/app/config' && request.method === 'GET') {
        const payload = await buildPublicAppConfigPayload(env);
        return jsonResponse(payload, 200);
      }

      // 2. GET /api/tasks/status
      if (pathname === '/api/tasks/status' && request.method === 'GET') {
        const userId = url.searchParams.get('userId');
        if (!userId || String(userId).trim() === '' || String(userId).trim() === 'anonymous') {
          return jsonResponse({
            success: false,
            ok: false,
            error: 'INVALID_USER_ID',
            message: 'Valid Telegram user ID is required.'
          }, 400);
        }

        const state = await getUserState(userId, env, true);
        await syncUserProfileFromRequest(request, state, env);
        await unlockMatureDepositsForUser(state, env);

        const freeMining = getFreeMiningTiming(state);
        const appConfig = await buildPublicAppConfigPayload(env);
        return jsonResponse({
          success: true,
          ok: true,
          userId: state.userId,
          username: state.username,
          firstName: state.firstName,
          status: state.status,
          miningDisabled: state.miningDisabled,
          tasks: state.tasks,
          balance: state.balance,
          lockedBalance: state.lockedBalance || 0.00,
          lockedDeposits: getActiveLockedDeposits(state.deposits),
          serverTime: Date.now(),
          reservedBalance: state.reservedBalance || 0.00,
          totalEarned: state.totalEarned,
          miningEarnings: state.miningEarnings || 0.00,
          referralEarnings: state.referralEarnings || 0.00,
          totalReferrals: state.totalReferrals,
          miningPower: state.miningPower,
          wallet: state.wallet || null,
          createdAt: state.createdAt || null,
          claimedTasks: state.claimedTasks || [],
          redeemedGiftCodes: state.redeemedGiftCodes || [],
          appConfig,
          ...freeMining
        }, 200);
      }

      // 2a. GET /api/mining/free/status
      if (pathname === '/api/mining/free/status' && request.method === 'GET') {
        const userId = url.searchParams.get('userId');
        if (!userId || String(userId).trim() === '' || String(userId).trim() === 'anonymous') {
          return jsonResponse({
            success: false,
            ok: false,
            error: 'INVALID_USER_ID',
            message: 'Valid Telegram user ID is required.'
          }, 400);
        }

        const state = await getUserState(userId, env);
        await unlockMatureDepositsForUser(state, env);
        const cfg = await getAppConfig(env);
        const freeMining = getFreeMiningTiming(state);
        return jsonResponse({
          success: true,
          ok: true,
          userId: state.userId,
          balance: state.balance,
          lockedBalance: state.lockedBalance || 0.00,
          lockedDeposits: getActiveLockedDeposits(state.deposits),
          serverTime: Date.now(),
          totalEarned: state.totalEarned,
          miningEnabled: Boolean(cfg.miningEnabled && !state.miningDisabled),
          freeMiningReward: cfg.freeMiningReward,
          ...freeMining
        }, 200);
      }

      // 2a-2. POST /api/mining/free/claim
      if (pathname === '/api/mining/free/claim' && request.method === 'POST') {
        const cfg = await getAppConfig(env);
        if (cfg.maintenanceMode) {
          return jsonResponse({
            success: false,
            ok: false,
            claimed: false,
            error: 'MAINTENANCE_MODE',
            message: cfg.maintenanceMessage
          }, 503);
        }

        const body = await request.json().catch(() => ({}));
        const cleanId = cleanUserIdStr(body.userId);

        if (!cleanId || cleanId === 'anonymous' || cleanId === 'undefined' || cleanId === 'null') {
          return jsonResponse({
            success: false,
            ok: false,
            claimed: false,
            error: 'INVALID_USER_ID',
            message: 'Valid Telegram user ID is required to claim free mining.'
          }, 400);
        }

        if (activeFreeMiningClaims.has(cleanId)) {
          return jsonResponse({
            success: false,
            ok: false,
            claimed: false,
            error: 'CLAIM_IN_PROGRESS',
            message: 'Claim request already in progress. Please wait.'
          }, 429);
        }

        activeFreeMiningClaims.add(cleanId);
        try {
          const state = await getUserState(cleanId, env);
          if (state.status === 'suspended') {
            return jsonResponse({
              success: false,
              ok: false,
              claimed: false,
              error: 'USER_SUSPENDED',
              message: 'Your account is suspended. Please contact support.'
            }, 403);
          }
          if (!cfg.miningEnabled || state.miningDisabled) {
            return jsonResponse({
              success: false,
              ok: false,
              claimed: false,
              error: 'MINING_DISABLED',
              message: 'Mining is currently paused.'
            }, 403);
          }

          const now = Date.now();
          await unlockMatureDepositsForUser(state, env, now);
          const timingCheck = getFreeMiningTiming(state, now);
          if (timingCheck.nextFreeMiningClaimAt && now < timingCheck.nextFreeMiningClaimAt) {
            return jsonResponse({
              success: false,
              ok: false,
              claimed: false,
              error: 'COOLDOWN_ACTIVE',
              message: 'Your free mining reward is still on cooldown.',
              balance: state.balance,
              totalEarned: state.totalEarned,
              ...timingCheck
            }, 429);
          }

          const reward = roundUsd(cfg.freeMiningReward);
          state.lastFreeMiningClaimAt = now;
          state.nextFreeMiningClaimAt = now + FREE_MINING_COOLDOWN_MS;
          state.balance = roundUsd(state.balance + reward);
          state.totalEarned = roundUsd((state.totalEarned || 0) + reward);
          state.miningEarnings = roundUsd((state.miningEarnings || 0) + reward);
          if (!Array.isArray(state.rewardHistory)) state.rewardHistory = [];
          state.rewardHistory.push({
            type: 'free_mining',
            taskId: 'free_mining',
            amount: reward,
            claimedAt: now,
            nextClaimAt: state.nextFreeMiningClaimAt
          });

          await saveUserState(cleanId, state, env);
          const timing = getFreeMiningTiming(state, now);
          return jsonResponse({
            success: true,
            ok: true,
            claimed: true,
            reward,
            newBalance: state.balance,
            balance: state.balance,
            lockedBalance: state.lockedBalance || 0.00,
            lockedDeposits: getActiveLockedDeposits(state.deposits),
            serverTime: now,
            totalEarned: state.totalEarned,
            ...timing
          }, 200);
        } finally {
          activeFreeMiningClaims.delete(cleanId);
        }
      }

      // 2b. GET /api/user/wallet
      if (pathname === '/api/user/wallet' && request.method === 'GET') {
        const userId = url.searchParams.get('userId');
        if (!userId || String(userId).trim() === '' || String(userId).trim() === 'anonymous') {
          return jsonResponse({ ok: false, error: 'INVALID_USER_ID', message: 'Valid Telegram user ID is required.' }, 400);
        }
        const state = await getUserState(userId, env);
        return jsonResponse({
          ok: true,
          wallet: state.wallet || null,
          balance: state.balance,
          totalEarned: state.totalEarned,
          createdAt: state.createdAt || null
        }, 200);
      }

      // 2c. POST /api/user/wallet
      if (pathname === '/api/user/wallet' && request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const { userId, wallet } = body;
        if (!wallet || typeof wallet !== 'string') {
          return jsonResponse({ ok: false, error: 'Invalid wallet address' }, 400);
        }
        const trimmed = wallet.trim();
        if (!/^0x[a-fA-F0-9]{40}$/.test(trimmed)) {
          return jsonResponse({
            ok: false,
            error: 'Invalid BEP20 address. Must start with 0x and contain exactly 40 hexadecimal characters (42 total).'
          }, 400);
        }
        if (!userId || String(userId).trim() === '' || String(userId).trim() === 'anonymous') {
          return jsonResponse({ ok: false, error: 'INVALID_USER_ID', message: 'Valid Telegram user ID is required.' }, 400);
        }
        const state = await getUserState(userId, env);
        if (state.status === 'suspended') {
          return jsonResponse({ ok: false, error: 'Account suspended.' }, 403);
        }
        state.wallet = trimmed;
        await saveUserState(userId, state, env);
        return jsonResponse({
          ok: true,
          wallet: state.wallet,
          balance: state.balance,
          totalEarned: state.totalEarned,
          createdAt: state.createdAt || null
        }, 200);
      }

      // 2c-2. POST /api/gifts/redeem
      if (pathname === '/api/gifts/redeem' && request.method === 'POST') {
        const cfg = await getAppConfig(env);
        if (cfg.maintenanceMode) {
          return jsonResponse({ ok: false, success: false, error: 'MAINTENANCE_MODE', message: cfg.maintenanceMessage }, 503);
        }
        const body = await request.json().catch(() => ({}));
        const cleanId = cleanUserIdStr(body.userId);
        if (!cleanId || cleanId === 'anonymous' || cleanId === 'undefined' || cleanId === 'null') {
          return jsonResponse({ ok: false, success: false, error: 'INVALID_USER_ID', message: 'Valid Telegram user ID is required.' }, 400);
        }
        const code = String(body.code || '').trim().toUpperCase();
        if (!code || code.length < 3 || code.length > 40) {
          return jsonResponse({ ok: false, success: false, error: 'INVALID_CODE', message: 'Please enter a valid gift code.' }, 400);
        }

        const state = await getUserState(cleanId, env);
        if (state.status === 'suspended') {
          return jsonResponse({ ok: false, success: false, error: 'USER_SUSPENDED', message: 'Your account is suspended.' }, 403);
        }

        const gifts = await getGiftsConfig(env);
        const giftIdx = gifts.findIndex(g => g.code === code);
        if (giftIdx < 0) {
          return jsonResponse({ ok: false, success: false, error: 'GIFT_NOT_FOUND', message: 'Gift code not found.' }, 404);
        }

        const gift = gifts[giftIdx];
        if (!gift.enabled) {
          return jsonResponse({ ok: false, success: false, error: 'GIFT_DISABLED', message: 'This gift code is no longer active.' }, 400);
        }
        const now = Date.now();
        if (gift.expiresAt && now > gift.expiresAt) {
          return jsonResponse({ ok: false, success: false, error: 'GIFT_EXPIRED', message: 'This gift code has expired.' }, 400);
        }
        if (gift.usedCount >= gift.maxUses) {
          return jsonResponse({ ok: false, success: false, error: 'GIFT_LIMIT_REACHED', message: 'This gift code has reached its maximum redemptions.' }, 400);
        }

        const alreadyRedeemed =
          (Array.isArray(state.redeemedGiftCodes) && state.redeemedGiftCodes.includes(code)) ||
          (Array.isArray(gift.redeemedBy) && gift.redeemedBy.some(r => String(r.userId) === cleanId));
        if (alreadyRedeemed) {
          return jsonResponse({ ok: false, success: false, error: 'ALREADY_REDEEMED', message: 'You have already redeemed this gift code.' }, 409);
        }

        const reward = roundUsd(gift.reward);
        state.balance = roundUsd(state.balance + reward);
        state.totalEarned = roundUsd((state.totalEarned || 0) + reward);
        if (!Array.isArray(state.redeemedGiftCodes)) state.redeemedGiftCodes = [];
        state.redeemedGiftCodes.push(code);
        if (!Array.isArray(state.rewardHistory)) state.rewardHistory = [];
        state.rewardHistory.push({ type: 'gift_code', taskId: `gift:${code}`, code, amount: reward, claimedAt: now });

        gift.usedCount += 1;
        gift.redeemedBy.unshift({ userId: cleanId, username: state.username || null, amount: reward, redeemedAt: now });
        gift.updatedAt = now;
        gifts[giftIdx] = gift;

        await saveUserState(cleanId, state, env);
        await saveGiftsConfig(gifts, env);

        return jsonResponse({
          ok: true,
          success: true,
          code,
          reward,
          newBalance: state.balance,
          totalEarned: state.totalEarned,
          message: `Gift code redeemed! +$${reward.toFixed(2)} USDT added to your Main Balance.`
        }, 200);
      }

      // 2d. GET /api/withdrawals
      if (pathname === '/api/withdrawals' && request.method === 'GET') {
        const cleanId = cleanUserIdStr(url.searchParams.get('userId'));
        if (!cleanId || cleanId === 'anonymous' || cleanId === 'undefined' || cleanId === 'null') {
          return jsonResponse({ ok: false, success: false, error: 'INVALID_USER_ID', message: 'Valid Telegram user ID is required.' }, 400);
        }

        const state = await getUserState(cleanId, env);
        await unlockMatureDepositsForUser(state, env);
        const cfg = await getAppConfig(env);
        return jsonResponse({
          ok: true,
          success: true,
          userId: state.userId,
          balance: state.balance,
          lockedBalance: state.lockedBalance || 0.00,
          lockedDeposits: getActiveLockedDeposits(state.deposits),
          serverTime: Date.now(),
          reservedBalance: state.reservedBalance || 0.00,
          totalEarned: state.totalEarned,
          wallet: state.wallet || null,
          minWithdrawal: cfg.minWithdrawal,
          withdrawalFee: cfg.withdrawalFee,
          withdrawals: normalizeWithdrawals(state.withdrawals)
        }, 200);
      }

      // 2e. POST /api/withdrawals/request
      if (pathname === '/api/withdrawals/request' && request.method === 'POST') {
        const cfg = await getAppConfig(env);
        if (cfg.maintenanceMode) {
          return jsonResponse({ ok: false, success: false, error: 'MAINTENANCE_MODE', message: cfg.maintenanceMessage }, 503);
        }

        const body = await request.json().catch(() => ({}));
        const { userId, amount: rawAmount, wallet: rawWallet, requestId } = body;
        const cleanId = cleanUserIdStr(userId);
        if (!cleanId || cleanId === 'anonymous' || cleanId === 'undefined' || cleanId === 'null') {
          return jsonResponse({ ok: false, success: false, error: 'INVALID_USER_ID', message: 'Valid Telegram user ID is required.' }, 400);
        }

        if (activeWithdrawalRequests.has(cleanId)) {
          return jsonResponse({ ok: false, success: false, error: 'WITHDRAWAL_IN_PROGRESS', message: 'Another withdrawal request is currently processing. Please wait.' }, 429);
        }

        activeWithdrawalRequests.add(cleanId);
        try {
          const state = await getUserState(cleanId, env);
          if (state.status === 'suspended') {
            return jsonResponse({ ok: false, success: false, error: 'USER_SUSPENDED', message: 'Your account is suspended. Withdrawals are disabled.' }, 403);
          }
          await syncUserProfileFromRequest(request, state, env, body.initData);
          await unlockMatureDepositsForUser(state, env);
          const minWithdrawal = cfg.minWithdrawal;
          const withdrawalFee = cfg.withdrawalFee;
          const cleanRequestId = requestId ? String(requestId).trim().slice(0, 80) : null;

          if (cleanRequestId) {
            const existingByReq = state.withdrawals.find(w => w.requestId && w.requestId === cleanRequestId);
            if (existingByReq) {
              return jsonResponse({
                ok: true,
                success: true,
                duplicate: true,
                message: 'Withdrawal request already submitted.',
                balance: state.balance,
                reservedBalance: state.reservedBalance || 0.00,
                minWithdrawal,
                withdrawalFee,
                withdrawal: existingByReq,
                withdrawals: normalizeWithdrawals(state.withdrawals)
              }, 200);
            }
          }

          const trimmedWallet = typeof rawWallet === 'string' ? rawWallet.trim() : '';
          if (!/^0x[a-fA-F0-9]{40}$/.test(trimmedWallet)) {
            return jsonResponse({ ok: false, success: false, error: 'INVALID_WALLET', message: 'Invalid BEP20 wallet address. Must start with 0x and be 42 characters long.' }, 400);
          }

          const parsedAmount = Number(rawAmount);
          if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
            return jsonResponse({ ok: false, success: false, error: 'INVALID_AMOUNT', message: 'Please enter a valid withdrawal amount.' }, 400);
          }

          const amount = roundUsd(parsedAmount);
          if (Math.abs(parsedAmount - amount) > 0.0001) {
            return jsonResponse({ ok: false, success: false, error: 'INVALID_AMOUNT_PRECISION', message: 'Withdrawal amount can have at most 2 decimal places.' }, 400);
          }
          if (amount < minWithdrawal) {
            return jsonResponse({ ok: false, success: false, error: 'BELOW_MINIMUM', message: `Minimum withdrawal amount is $${minWithdrawal.toFixed(2)} USDT.` }, 400);
          }
          if (amount <= withdrawalFee) {
            return jsonResponse({ ok: false, success: false, error: 'AMOUNT_TOO_LOW', message: `Withdrawal amount must exceed the $${withdrawalFee.toFixed(2)} USDT fee.` }, 400);
          }
          if (amount > state.balance) {
            return jsonResponse({ ok: false, success: false, error: 'INSUFFICIENT_BALANCE', message: `Insufficient available balance. Available: $${state.balance.toFixed(2)} USDT.` }, 400);
          }

          const now = Date.now();
          const rapidDup = state.withdrawals.find(w =>
            w.status === 'Pending' &&
            w.amount === amount &&
            w.wallet.toLowerCase() === trimmedWallet.toLowerCase() &&
            (now - w.createdAt) < 10000
          );
          if (rapidDup) {
            return jsonResponse({ ok: false, success: false, error: 'DUPLICATE_WITHDRAWAL', message: 'A matching pending withdrawal was just submitted. Please wait before retrying.', withdrawal: rapidDup }, 409);
          }

          const netAmount = roundUsd(amount - withdrawalFee);
          const rand = Math.random().toString(36).slice(2, 8).toUpperCase();
          const withdrawal = {
            id: `WD-${now}-${rand}`,
            requestId: cleanRequestId,
            userId: state.userId,
            amount,
            fee: withdrawalFee,
            netAmount,
            wallet: trimmedWallet,
            status: 'Pending',
            txHash: null,
            adminNote: null,
            createdAt: now,
            updatedAt: now,
            paidAt: null,
            refunded: false
          };

          state.balance = roundUsd(state.balance - amount);
          state.reservedBalance = roundUsd((state.reservedBalance || 0) + amount);
          if (!state.wallet) state.wallet = trimmedWallet;
          state.withdrawals = [withdrawal, ...normalizeWithdrawals(state.withdrawals)];

          await saveUserState(cleanId, state, env);
          await saveWithdrawalRecord(withdrawal, env);

          return jsonResponse({
            ok: true,
            success: true,
            message: 'Withdrawal request submitted and pending review.',
            balance: state.balance,
            lockedBalance: state.lockedBalance || 0.00,
            reservedBalance: state.reservedBalance,
            wallet: state.wallet,
            minWithdrawal,
            withdrawalFee,
            withdrawal,
            withdrawals: state.withdrawals,
            notification: {
              sent: false,
              reason: 'PENDING_NOTIFICATIONS_DISABLED'
            }
          }, 201);
        } finally {
          activeWithdrawalRequests.delete(cleanId);
        }
      }

      // 2h. GET /api/deposits
      if (pathname === '/api/deposits' && request.method === 'GET') {
        const cleanId = cleanUserIdStr(url.searchParams.get('userId'));
        if (!cleanId || cleanId === 'anonymous' || cleanId === 'undefined' || cleanId === 'null') {
          return jsonResponse({ ok: false, success: false, error: 'INVALID_USER_ID', message: 'Valid Telegram user ID is required.' }, 400);
        }

        const cfg = await getAppConfig(env);
        const state = await getUserState(cleanId, env);
        await unlockMatureDepositsForUser(state, env);
        return jsonResponse({
          ok: true,
          success: true,
          userId: state.userId,
          balance: state.balance,
          lockedBalance: state.lockedBalance || 0.00,
          lockedDeposits: getActiveLockedDeposits(state.deposits),
          reservedBalance: state.reservedBalance || 0.00,
          depositAddress: cfg.depositAddress,
          network: 'BNB Smart Chain (BEP20)',
          token: 'USDT',
          minDeposit: cfg.minDeposit,
          lockHours: 120,
          serverTime: Date.now(),
          deposits: normalizeDeposits(state.deposits, cfg.depositAddress)
        }, 200);
      }

      // 2i. POST /api/deposits/request
      if (pathname === '/api/deposits/request' && request.method === 'POST') {
        const cfg = await getAppConfig(env);
        if (cfg.maintenanceMode) {
          return jsonResponse({ ok: false, success: false, error: 'MAINTENANCE_MODE', message: cfg.maintenanceMessage }, 503);
        }

        const body = await request.json().catch(() => ({}));
        const { userId, amount: rawAmount, txid: rawTxid } = body;
        const cleanId = cleanUserIdStr(userId);
        if (!cleanId || cleanId === 'anonymous' || cleanId === 'undefined' || cleanId === 'null') {
          return jsonResponse({ ok: false, success: false, error: 'INVALID_USER_ID', message: 'Valid Telegram user ID is required.' }, 400);
        }

        const trimmedTxid = typeof rawTxid === 'string' ? rawTxid.trim().toLowerCase() : '';
        if (!/^0x[a-f0-9]{64}$/.test(trimmedTxid)) {
          return jsonResponse({ ok: false, success: false, error: 'INVALID_TXID', message: 'Invalid TXID. Must be a 66-character BNB Smart Chain transaction hash starting with 0x.' }, 400);
        }

        const parsedAmount = Number(rawAmount);
        if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
          return jsonResponse({ ok: false, success: false, error: 'INVALID_AMOUNT', message: 'Please enter a valid USDT deposit amount.' }, 400);
        }

        const amount = roundUsd(parsedAmount);
        if (Math.abs(parsedAmount - amount) > 0.0001) {
          return jsonResponse({ ok: false, success: false, error: 'INVALID_AMOUNT_PRECISION', message: 'Deposit amount can have at most 2 decimal places.' }, 400);
        }

        const minDeposit = cfg.minDeposit || MIN_DEPOSIT_AMOUNT;
        if (amount < minDeposit) {
          return jsonResponse({ ok: false, success: false, error: 'BELOW_MINIMUM_DEPOSIT', message: `Minimum deposit amount is $${minDeposit.toFixed(2)} USDT.` }, 400);
        }

        if (activeDepositTxLocks.has(trimmedTxid)) {
          return jsonResponse({ ok: false, success: false, error: 'DEPOSIT_IN_PROGRESS', message: 'This transaction is already being processed. Please wait.' }, 429);
        }

        activeDepositTxLocks.add(trimmedTxid);
        try {
          const kv = getKV(env);
          if (!kv) throw new Error('KV_NOT_BOUND');

          const state = await getUserState(cleanId, env);
          if (state.status === 'suspended') {
            return jsonResponse({ ok: false, success: false, error: 'USER_SUSPENDED', message: 'Your account is suspended. Deposits are disabled.' }, 403);
          }
          await syncUserProfileFromRequest(request, state, env, body.initData);

          const existingTxId = await kv.get(`zenivora:deposit:tx:${trimmedTxid}`);
          const allDeposits = await getGlobalDeposits(env);
          const existingGlobal = existingTxId
            ? (allDeposits.find(d => d.id === existingTxId) || { id: existingTxId, txid: trimmedTxid })
            : allDeposits.find(d => d.txid === trimmedTxid);
          if (existingGlobal) {
            return jsonResponse({ ok: false, success: false, error: 'DUPLICATE_TXID', message: 'This TXID has already been submitted.', deposit: existingGlobal }, 409);
          }

          const now = Date.now();
          const rand = Math.random().toString(36).slice(2, 8).toUpperCase();
          const deposit = {
            id: `DEP-${now}-${rand}`,
            userId: state.userId,
            amount,
            txid: trimmedTxid,
            depositAddress: cfg.depositAddress || SHARED_DEPOSIT_ADDRESS,
            network: 'BNB Smart Chain (BEP20)',
            token: 'USDT',
            status: 'Pending Review',
            createdAt: now,
            updatedAt: now,
            approvedAt: null,
            unlockAt: null,
            unlockedAt: null,
            credited: false,
            unlocked: false,
            confirmations: null,
            blockNumber: null,
            verifiedAmount: null,
            fromAddress: null,
            adminNote: null
          };

          state.deposits = [deposit, ...normalizeDeposits(state.deposits, cfg.depositAddress)];
          await saveUserState(cleanId, state, env);
          await saveDepositRecord(deposit, env);

          return jsonResponse({
            ok: true,
            success: true,
            message: 'Deposit submitted and pending review.',
            balance: state.balance,
            lockedBalance: state.lockedBalance || 0.00,
            lockedDeposits: getActiveLockedDeposits(state.deposits),
            serverTime: now,
            deposit,
            deposits: state.deposits,
            notification: {
              sent: false,
              reason: 'PENDING_NOTIFICATIONS_DISABLED'
            }
          }, 201);
        } finally {
          activeDepositTxLocks.delete(trimmedTxid);
        }
      }

      // 3. POST /api/tasks/verify
      if (pathname === '/api/tasks/verify' && request.method === 'POST') {
        const cfg = await getAppConfig(env);
        if (cfg.maintenanceMode) {
          return jsonResponse({ success: false, joined: false, error: 'MAINTENANCE_MODE', message: cfg.maintenanceMessage }, 503);
        }
        const body = await request.json().catch(() => ({}));
        const { taskId, task_id, userId } = body;
        const taskDef = await resolveTaskDefinition(taskId || (task_id ? String(task_id) : 'task_channel'), env);
        if (!taskDef || !taskDef.enabled) {
          return jsonResponse({ success: false, joined: false, error: 'INVALID_TASK', message: 'Task not found or disabled.' }, 400);
        }
        if (!userId || String(userId).trim() === '' || String(userId).trim() === 'anonymous') {
          return jsonResponse({ success: false, joined: false, error: 'INVALID_USER_ID', message: 'Valid Telegram user ID is required.' }, 400);
        }

        const state = await getUserState(userId, env);
        if (state.status === 'suspended') {
          return jsonResponse({ success: false, joined: false, error: 'USER_SUSPENDED', message: 'Your account is suspended.' }, 403);
        }

        const targetKey = taskDef.id;
        if (!state.tasks[targetKey]) state.tasks[targetKey] = { verified: false, claimed: false };

        if (state.tasks[targetKey].verified || state.tasks[targetKey].claimed || (Array.isArray(state.claimedTasks) && state.claimedTasks.includes(targetKey))) {
          return jsonResponse({
            success: true,
            joined: true,
            ok: true,
            verified: true,
            claimed: Boolean(state.tasks[targetKey].claimed || state.claimedTasks?.includes(targetKey))
          }, 200);
        }

        if (taskDef.verificationType === 'link_visit' || taskDef.verificationType === 'manual') {
          state.tasks[targetKey].verified = true;
          await saveUserState(userId, state, env);
          return jsonResponse({ success: true, joined: true, ok: true, verified: true, claimed: Boolean(state.tasks[targetKey].claimed) }, 200);
        }

        const channel = taskDef.chatTarget || extractChatTargetFromUrl(taskDef.url);
        const botToken = env?.TELEGRAM_BOT_TOKEN || env?.BOT_TOKEN;
        const result = await verifyTelegramMembershipWithBot(channel, userId, botToken);

        if (result.status === 'SUCCESS' && result.joined) {
          state.tasks[targetKey].verified = true;
          await saveUserState(userId, state, env);
          return jsonResponse({ success: true, joined: true, ok: true, verified: true, claimed: Boolean(state.tasks[targetKey].claimed) }, 200);
        }

        if (result.status === 'NOT_JOINED') {
          return jsonResponse({ success: false, joined: false, error: 'NOT_JOINED', message: result.message || 'Please join the Telegram channel first.' }, 403);
        }
        if (result.status === 'CONFIG_ERROR') {
          return jsonResponse({ success: false, joined: false, status: 'CONFIG_ERROR', error: 'CONFIG_ERROR', message: result.message }, 503);
        }
        if (result.status === 'INVALID_USER') {
          return jsonResponse({ success: false, joined: false, status: 'INVALID_USER', error: 'INVALID_USER', message: result.message }, 400);
        }
        return jsonResponse({
          success: false,
          joined: false,
          status: result.status || 'TELEGRAM_ERROR',
          error: result.error || 'TELEGRAM_ERROR',
          message: result.message || 'Telegram verification failed',
          details: result.details || 'Unable to verify membership at this time.'
        }, 502);
      }

      // 4. POST /api/tasks/claim
      if (pathname === '/api/tasks/claim' && request.method === 'POST') {
        const cfg = await getAppConfig(env);
        if (cfg.maintenanceMode) {
          return jsonResponse({ success: false, claimed: false, error: 'MAINTENANCE_MODE', message: cfg.maintenanceMessage }, 503);
        }

        const body = await request.json().catch(() => ({}));
        const { taskId, task_id, userId } = body;
        const taskDef = await resolveTaskDefinition(taskId || (task_id ? String(task_id) : 'task_channel'), env);
        if (!taskDef || !taskDef.enabled) {
          return jsonResponse({ success: false, claimed: false, error: 'INVALID_TASK', message: 'Task not found or disabled.' }, 400);
        }
        if (!userId || String(userId).trim() === '' || String(userId).trim() === 'anonymous') {
          return jsonResponse({ success: false, claimed: false, error: 'INVALID_USER_ID', message: 'Valid Telegram user ID is required to claim rewards.' }, 400);
        }

        const state = await getUserState(userId, env);
        if (state.status === 'suspended') {
          return jsonResponse({ success: false, claimed: false, error: 'USER_SUSPENDED', message: 'Your account is suspended.' }, 403);
        }

        const targetKey = taskDef.id;
        if (!state.tasks[targetKey]) state.tasks[targetKey] = { verified: false, claimed: false };

        if (state.tasks[targetKey].claimed || (Array.isArray(state.claimedTasks) && state.claimedTasks.includes(targetKey))) {
          return jsonResponse({
            success: true,
            claimed: true,
            alreadyClaimed: true,
            message: 'Task reward has already been claimed.',
            newBalance: state.balance,
            totalEarned: state.totalEarned,
            tasks: state.tasks,
            claimedTasks: state.claimedTasks
          }, 200);
        }

        if (!state.tasks[targetKey].verified) {
          if (taskDef.verificationType === 'telegram_channel' || taskDef.verificationType === 'telegram_group') {
            const channel = taskDef.chatTarget || extractChatTargetFromUrl(taskDef.url);
            const botToken = env?.TELEGRAM_BOT_TOKEN || env?.BOT_TOKEN;
            const result = await verifyTelegramMembershipWithBot(channel, userId, botToken);
            if (result.status !== 'SUCCESS' || !result.joined) {
              return jsonResponse({ success: false, claimed: false, error: 'NOT_VERIFIED', message: 'Please verify Telegram channel membership before claiming reward.' }, 400);
            }
            state.tasks[targetKey].verified = true;
          } else {
            return jsonResponse({ success: false, claimed: false, error: 'NOT_VERIFIED', message: 'Please verify task completion before claiming reward.' }, 400);
          }
        }

        const reward = roundUsd(taskDef.reward >= 0 ? taskDef.reward : 0.01);
        state.tasks[targetKey].claimed = true;
        state.tasks[targetKey].verified = true;
        if (!state.claimedTasks.includes(targetKey)) state.claimedTasks.push(targetKey);
        state.balance = roundUsd(state.balance + reward);
        state.totalEarned = roundUsd((state.totalEarned || 0) + reward);
        if (!Array.isArray(state.rewardHistory)) state.rewardHistory = [];
        state.rewardHistory.push({ type: 'task', taskId: targetKey, amount: reward, claimedAt: Date.now() });

        await saveUserState(userId, state, env);
        return jsonResponse({
          success: true,
          claimed: true,
          reward,
          newBalance: state.balance,
          totalEarned: state.totalEarned,
          tasks: state.tasks,
          claimedTasks: state.claimedTasks
        }, 200);
      }

      // =====================================================
      // ADMIN API ROUTES (All protected by verifyAdminRequest)
      // =====================================================

      if (pathname === '/api/admin/session' && request.method === 'GET') {
        const auth = await verifyAdminRequest(request, env);
        if (!auth.ok) {
          if (auth.error === 'FORBIDDEN_ADMIN') {
            return authFailResponse(auth);
          }
          const configuredSecret = Boolean(String(env?.ADMIN_SECRET || '').trim());
          const botTokenConfigured = Boolean(String(env?.TELEGRAM_BOT_TOKEN || env?.BOT_TOKEN || '').trim());
          const rawAdminIdsEnv = String(env?.ADMIN_TELEGRAM_IDS ?? env?.ADMIN_TELEGRAM_ID ?? '').trim();
          const parsedAdminIds = getConfiguredAdminIds(env);
          const telegramAdminConfigured = parsedAdminIds.length > 0;
          return jsonResponse({
            ok: false,
            success: false,
            authorized: false,
            error: auth.error,
            message: auth.message,
            telegramCheckReason: auth.telegramCheckReason || null,
            telegramInitProvided: Boolean(
              request.headers.get('X-Telegram-Init-Data') || request.headers.get('x-telegram-init-data')
            ),
            secretAuthAvailable: configuredSecret,
            telegramAuthAvailable: Boolean(botTokenConfigured && telegramAdminConfigured),
            adminIdsConfigured: telegramAdminConfigured,
            diagnostics: {
              hasAdminSecret: configuredSecret,
              hasTelegramBotToken: botTokenConfigured,
              hasNotificationChatId: Boolean(resolveNotificationChatId(env)),
              hasAdminTelegramIds: Boolean(rawAdminIdsEnv),
              adminIdsCount: parsedAdminIds.length,
              telegramAuthAvailable: Boolean(botTokenConfigured && telegramAdminConfigured),
              workerVersion: '2026-12-08-admin-v2'
            }
          }, auth.status);
        }
        return jsonResponse({
          ok: true,
          success: true,
          authorized: true,
          adminId: auth.adminId,
          username: auth.username || null,
          authMethod: auth.authMethod,
          diagnostics: {
            hasAdminSecret: Boolean(String(env?.ADMIN_SECRET || '').trim()),
            hasTelegramBotToken: Boolean(String(env?.TELEGRAM_BOT_TOKEN || env?.BOT_TOKEN || '').trim()),
            hasNotificationChatId: Boolean(resolveNotificationChatId(env)),
            hasAdminTelegramIds: Boolean(String(env?.ADMIN_TELEGRAM_IDS ?? env?.ADMIN_TELEGRAM_ID ?? '').trim()),
            adminIdsCount: getConfiguredAdminIds(env).length,
            telegramAuthAvailable: true,
            workerVersion: '2026-12-08-admin-v2'
          }
        }, 200);
      }

      if (pathname === '/api/admin/dashboard' && request.method === 'GET') {
        const auth = await verifyAdminRequest(request, env);
        if (!auth.ok) return authFailResponse(auth);

        await processMatureDeposits(env);
        const [users, deposits, withdrawals, auditLogs] = await Promise.all([
          listAllUsersFromKV(env),
          getGlobalDeposits(env),
          getGlobalWithdrawals(env),
          getAuditLogs(env)
        ]);

        const activeUsers = users.filter(u => u.status !== 'suspended').length;
        const suspendedUsers = users.filter(u => u.status === 'suspended').length;
        const pendingDeposits = deposits.filter(d => d.status === 'Pending Review');
        const approvedDeposits = deposits.filter(d => d.status === 'Locked (120h)' || d.status === 'Completed');
        const pendingWithdrawals = withdrawals.filter(w => w.status === 'Pending' || w.status === 'Approved');
        const completedWithdrawals = withdrawals.filter(w => w.status === 'Paid');

        return jsonResponse({
          ok: true,
          success: true,
          stats: {
            totalUsers: users.length,
            activeUsers,
            suspendedUsers,
            pendingDepositsCount: pendingDeposits.length,
            pendingDepositsAmount: roundUsd(pendingDeposits.reduce((s, d) => s + (Number(d.amount) || 0), 0)),
            approvedDepositsCount: approvedDeposits.length,
            approvedDepositsAmount: roundUsd(approvedDeposits.reduce((s, d) => s + (Number(d.verifiedAmount ?? d.amount) || 0), 0)),
            pendingWithdrawalsCount: pendingWithdrawals.length,
            pendingWithdrawalsAmount: roundUsd(pendingWithdrawals.reduce((s, w) => s + (Number(w.amount) || 0), 0)),
            completedWithdrawalsCount: completedWithdrawals.length,
            completedWithdrawalsAmount: roundUsd(completedWithdrawals.reduce((s, w) => s + (Number(w.amount) || 0), 0)),
            totalMainBalance: roundUsd(users.reduce((s, u) => s + (Number(u.balance) || 0), 0)),
            totalLockedBalance: roundUsd(users.reduce((s, u) => s + (Number(u.lockedBalance) || 0), 0)),
            totalReservedBalance: roundUsd(users.reduce((s, u) => s + (Number(u.reservedBalance) || 0), 0)),
            totalMiningEarnings: roundUsd(users.reduce((s, u) => s + (Number(u.miningEarnings) || 0), 0)),
            totalReferralEarnings: roundUsd(users.reduce((s, u) => s + (Number(u.referralEarnings) || 0), 0))
          },
          recent: {
            registrations: users.slice(0, 6).map(u => ({
              userId: u.userId,
              username: u.username,
              firstName: u.firstName,
              status: u.status,
              balance: u.balance,
              lockedBalance: u.lockedBalance,
              createdAt: u.createdAt
            })),
            deposits: deposits.slice(0, 6),
            withdrawals: withdrawals.slice(0, 6),
            adminActions: auditLogs.slice(0, 8)
          },
          serverTime: Date.now()
        }, 200);
      }

      if (pathname === '/api/admin/users' && request.method === 'GET') {
        const auth = await verifyAdminRequest(request, env);
        if (!auth.ok) return authFailResponse(auth);

        await processMatureDeposits(env);
        const search = String(url.searchParams.get('search') || '').trim().toLowerCase();
        const statusFilter = String(url.searchParams.get('status') || '').trim().toLowerCase();
        const page = Math.max(1, parseInt(url.searchParams.get('page'), 10) || 1);
        const limit = Math.min(100, Math.max(5, parseInt(url.searchParams.get('limit'), 10) || 20));

        let users = await listAllUsersFromKV(env);
        if (statusFilter === 'active' || statusFilter === 'suspended') {
          users = users.filter(u => u.status === statusFilter);
        }
        if (search) {
          users = users.filter(u =>
            u.userId.toLowerCase().includes(search) ||
            (u.username && u.username.toLowerCase().includes(search)) ||
            (u.firstName && u.firstName.toLowerCase().includes(search))
          );
        }

        const total = users.length;
        const totalPages = Math.max(1, Math.ceil(total / limit));
        const safePage = Math.min(page, totalPages);
        const offset = (safePage - 1) * limit;
        const paged = users.slice(offset, offset + limit).map(u => ({
          userId: u.userId,
          username: u.username,
          firstName: u.firstName,
          status: u.status,
          miningDisabled: u.miningDisabled,
          balance: u.balance,
          lockedBalance: u.lockedBalance,
          reservedBalance: u.reservedBalance,
          totalEarned: u.totalEarned,
          miningEarnings: u.miningEarnings,
          referralEarnings: u.referralEarnings,
          totalReferrals: u.totalReferrals,
          wallet: u.wallet,
          depositCount: u.deposits.length,
          withdrawalCount: u.withdrawals.length,
          createdAt: u.createdAt
        }));

        return jsonResponse({ ok: true, success: true, total, page: safePage, limit, totalPages, users: paged }, 200);
      }

      if (pathname.startsWith('/api/admin/users/') && request.method === 'GET' && !['status', 'balance'].includes(pathname.slice('/api/admin/users/'.length))) {
        const auth = await verifyAdminRequest(request, env);
        if (!auth.ok) return authFailResponse(auth);

        const cleanId = cleanUserIdStr(pathname.slice('/api/admin/users/'.length));
        const kv = getKV(env);
        const exists = await kv.get(getCanonicalUserKey(cleanId));
        if (!exists) {
          return jsonResponse({ ok: false, success: false, error: 'USER_NOT_FOUND', message: 'User not found.' }, 404);
        }
        const state = await getUserState(cleanId, env);
        await unlockMatureDepositsForUser(state, env);
        return jsonResponse({ ok: true, success: true, user: state }, 200);
      }

      if (pathname === '/api/admin/users/status' && request.method === 'POST') {
        const auth = await verifyAdminRequest(request, env);
        if (!auth.ok) return authFailResponse(auth);

        const body = await request.json().catch(() => ({}));
        const cleanId = cleanUserIdStr(body.userId);
        if (!cleanId) {
          return jsonResponse({ ok: false, success: false, error: 'INVALID_USER_ID', message: 'userId is required.' }, 400);
        }
        const state = await getUserState(cleanId, env);
        const previous = { status: state.status, miningDisabled: state.miningDisabled };

        if (body.status !== undefined) {
          if (body.status !== 'active' && body.status !== 'suspended') {
            return jsonResponse({ ok: false, success: false, error: 'INVALID_STATUS', message: 'Status must be active or suspended.' }, 400);
          }
          state.status = body.status;
        }
        if (body.miningDisabled !== undefined) {
          state.miningDisabled = Boolean(body.miningDisabled);
        }

        await saveUserState(cleanId, state, env);
        await appendAuditLog({
          adminId: auth.adminId,
          authMethod: auth.authMethod,
          action: body.status !== undefined ? 'USER_STATUS_UPDATE' : 'USER_MINING_TOGGLE',
          target: `user:${cleanId}`,
          previousValue: previous,
          newValue: { status: state.status, miningDisabled: state.miningDisabled },
          reason: body.reason || (body.status === 'suspended' ? 'Suspended by admin' : 'Updated by admin')
        }, env);

        return jsonResponse({ ok: true, success: true, user: state }, 200);
      }

      if (pathname === '/api/admin/users/balance' && request.method === 'POST') {
        const auth = await verifyAdminRequest(request, env);
        if (!auth.ok) return authFailResponse(auth);

        const body = await request.json().catch(() => ({}));
        const { userId, balanceType, operation, amount: rawAmount, reason, idempotencyKey } = body;
        const cleanId = cleanUserIdStr(userId);
        if (!cleanId) {
          return jsonResponse({ ok: false, success: false, error: 'INVALID_USER_ID', message: 'userId is required.' }, 400);
        }
        if (balanceType !== 'main' && balanceType !== 'locked') {
          return jsonResponse({ ok: false, success: false, error: 'INVALID_BALANCE_TYPE', message: 'balanceType must be main or locked.' }, 400);
        }
        if (operation !== 'credit' && operation !== 'debit') {
          return jsonResponse({ ok: false, success: false, error: 'INVALID_OPERATION', message: 'operation must be credit or debit.' }, 400);
        }
        const cleanReason = String(reason || '').trim();
        if (cleanReason.length < 3) {
          return jsonResponse({ ok: false, success: false, error: 'REASON_REQUIRED', message: 'A clear adjustment reason (min 3 characters) is required.' }, 400);
        }
        const parsedAmount = Number(rawAmount);
        if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
          return jsonResponse({ ok: false, success: false, error: 'INVALID_AMOUNT', message: 'Amount must be a positive number.' }, 400);
        }
        const amount = roundUsd(parsedAmount);
        if (Math.abs(parsedAmount - amount) > 0.0001 || amount <= 0) {
          return jsonResponse({ ok: false, success: false, error: 'INVALID_AMOUNT_PRECISION', message: 'Amount can have at most 2 decimal places.' }, 400);
        }

        const kv = getKV(env);
        const cleanIdem = idempotencyKey ? String(idempotencyKey).trim().slice(0, 80) : '';
        if (cleanIdem) {
          const existingRaw = await kv.get(`zenivora:admin:adj:${cleanIdem}`);
          if (existingRaw) {
            const existing = typeof existingRaw === 'string' ? JSON.parse(existingRaw) : existingRaw;
            const currentState = await getUserState(cleanId, env);
            return jsonResponse({ ok: true, success: true, duplicate: true, adjustment: existing, user: currentState }, 200);
          }
        }

        const state = await getUserState(cleanId, env);
        const field = balanceType === 'locked' ? 'lockedBalance' : 'balance';
        const previousBalance = roundUsd(state[field] || 0);
        const delta = operation === 'credit' ? amount : -amount;
        const newBalance = roundUsd(previousBalance + delta);
        if (newBalance < 0) {
          return jsonResponse({
            ok: false,
            success: false,
            error: 'NEGATIVE_BALANCE_FORBIDDEN',
            message: `Cannot deduct $${amount.toFixed(2)}: user only has $${previousBalance.toFixed(2)} in ${balanceType === 'locked' ? 'Locked Balance' : 'Main Balance'}.`
          }, 400);
        }

        state[field] = newBalance;
        const adjRecord = {
          id: `ADJ-${Date.now()}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`,
          idempotencyKey: cleanIdem || null,
          balanceType,
          operation,
          amount,
          previousBalance,
          newBalance,
          reason: cleanReason,
          adminId: auth.adminId,
          createdAt: Date.now()
        };
        if (!Array.isArray(state.balanceAdjustments)) state.balanceAdjustments = [];
        state.balanceAdjustments.unshift(adjRecord);

        await saveUserState(cleanId, state, env);
        if (cleanIdem) {
          await kv.put(`zenivora:admin:adj:${cleanIdem}`, JSON.stringify(adjRecord));
        }

        await appendAuditLog({
          adminId: auth.adminId,
          authMethod: auth.authMethod,
          action: balanceType === 'locked' ? 'ADMIN_LOCKED_BALANCE_ADJUST' : 'ADMIN_MAIN_BALANCE_ADJUST',
          target: `user:${cleanId}`,
          previousValue: { [field]: previousBalance },
          newValue: { [field]: newBalance, operation, amount },
          reason: cleanReason
        }, env);

        runInBackground(ctx, sendTelegramNotification({
          eventTitle: `Admin Balance Adjustment (${balanceType === 'locked' ? 'Locked' : 'Main'})`,
          userId: cleanId,
          amount,
          status: `${operation.toUpperCase()} ($${previousBalance.toFixed(2)} → $${newBalance.toFixed(2)})`,
          note: cleanReason,
          category: 'admin'
        }, env));

        return jsonResponse({ ok: true, success: true, adjustment: adjRecord, user: state }, 200);
      }

      if (pathname === '/api/admin/deposits' && request.method === 'GET') {
        const auth = await verifyAdminRequest(request, env);
        if (!auth.ok) return authFailResponse(auth);

        await processMatureDeposits(env);
        const cfg = await getAppConfig(env);
        const statusFilter = (url.searchParams.get('status') || '').trim();
        const search = (url.searchParams.get('search') || '').trim().toLowerCase();
        const page = Math.max(1, parseInt(url.searchParams.get('page'), 10) || 1);
        const limit = Math.min(100, Math.max(5, parseInt(url.searchParams.get('limit'), 10) || 50));

        const all = await getGlobalDeposits(env);
        const statusCounts = {
          total: all.length,
          pendingReview: all.filter(d => d.status === 'Pending Review').length,
          locked: all.filter(d => d.status === 'Locked (120h)').length,
          completed: all.filter(d => d.status === 'Completed').length,
          rejected: all.filter(d => d.status === 'Rejected').length
        };

        let list = all;
        if (statusFilter) {
          if (!ALLOWED_DEPOSIT_STATUSES.includes(statusFilter)) {
            return jsonResponse({ ok: false, success: false, error: 'INVALID_STATUS', message: `Status must be one of: ${ALLOWED_DEPOSIT_STATUSES.join(', ')}.` }, 400);
          }
          list = list.filter(d => d.status === statusFilter);
        }
        if (search) {
          list = list.filter(d =>
            String(d.userId || '').toLowerCase().includes(search) ||
            String(d.txid || '').toLowerCase().includes(search) ||
            String(d.id || '').toLowerCase().includes(search)
          );
        }

        const total = list.length;
        const totalPages = Math.max(1, Math.ceil(total / limit));
        const safePage = Math.min(page, totalPages);
        const paged = list.slice((safePage - 1) * limit, safePage * limit);

        return jsonResponse({
          ok: true,
          success: true,
          count: total,
          page: safePage,
          limit,
          totalPages,
          statusCounts,
          depositAddress: cfg.depositAddress,
          serverTime: Date.now(),
          deposits: paged
        }, 200);
      }

      if (pathname === '/api/admin/deposits/approve' && request.method === 'POST') {
        const auth = await verifyAdminRequest(request, env);
        if (!auth.ok) return authFailResponse(auth);

        const body = await request.json().catch(() => ({}));
        const { depositId, adminNote } = body;
        const cleanDepositId = String(depositId || '').trim();
        if (!cleanDepositId) {
          return jsonResponse({ ok: false, success: false, error: 'MISSING_DEPOSIT_ID', message: 'depositId is required.' }, 400);
        }

        if (activeAdminDepositLocks.has(cleanDepositId)) {
          return jsonResponse({ ok: false, success: false, error: 'APPROVAL_IN_PROGRESS', message: 'This deposit is currently being processed.' }, 429);
        }

        activeAdminDepositLocks.add(cleanDepositId);
        try {
          const kv = getKV(env);
          if (!kv) throw new Error('KV_NOT_BOUND');

          let record = null;
          const directRaw = await kv.get(`zenivora:deposit:${cleanDepositId}`);
          if (directRaw) {
            record = typeof directRaw === 'string' ? JSON.parse(directRaw) : directRaw;
          } else {
            const allDeposits = await getGlobalDeposits(env);
            record = allDeposits.find(d => d.id === cleanDepositId) || null;
          }
          if (!record) {
            return jsonResponse({ ok: false, success: false, error: 'DEPOSIT_NOT_FOUND', message: 'Deposit request not found.' }, 404);
          }
          if (record.status !== 'Pending Review' || record.credited) {
            return jsonResponse({ ok: false, success: false, error: 'ALREADY_PROCESSED', message: `Deposit is already in status ${record.status}.` }, 400);
          }

          const creditGuardKey = `zenivora:deposit:credited:${record.txid.toLowerCase()}`;
          if (await kv.get(creditGuardKey)) {
            return jsonResponse({ ok: false, success: false, error: 'TXID_ALREADY_CREDITED', message: 'This TXID has already been credited.' }, 409);
          }

          const chainCheck = await verifyBscUsdtDepositOnChain(record.txid, record.amount, env, record.depositAddress || SHARED_DEPOSIT_ADDRESS);
          if (!chainCheck.ok) {
            return jsonResponse({ ok: false, success: false, error: chainCheck.error, message: chainCheck.message }, chainCheck.status || 400);
          }

          const state = await getUserState(record.userId, env);
          const prevLocked = roundUsd(state.lockedBalance || 0);
          const now = Date.now();
          const unlockAt = now + DEPOSIT_LOCK_MS;
          const updatedRecord = {
            ...record,
            status: 'Locked (120h)',
            credited: true,
            unlocked: false,
            approvedAt: now,
            unlockAt,
            updatedAt: now,
            confirmations: chainCheck.confirmations,
            blockNumber: chainCheck.blockNumber,
            verifiedAmount: chainCheck.verifiedAmount,
            fromAddress: chainCheck.fromAddress,
            adminNote: adminNote !== undefined && adminNote !== null ? String(adminNote).trim() : (record.adminNote || null)
          };

          state.lockedBalance = roundUsd(prevLocked + chainCheck.verifiedAmount);
          const idx = state.deposits.findIndex(d => d.id === cleanDepositId);
          if (idx >= 0) state.deposits[idx] = updatedRecord;
          else state.deposits.unshift(updatedRecord);

          await kv.put(creditGuardKey, JSON.stringify({ depositId: cleanDepositId, userId: record.userId, amount: chainCheck.verifiedAmount, creditedAt: now }));
          await saveUserState(record.userId, state, env);
          await saveDepositRecord(updatedRecord, env);

          await appendAuditLog({
            adminId: auth.adminId,
            authMethod: auth.authMethod,
            action: 'DEPOSIT_APPROVE',
            target: `deposit:${cleanDepositId} (user:${record.userId})`,
            previousValue: { status: record.status, lockedBalance: prevLocked },
            newValue: { status: updatedRecord.status, lockedBalance: state.lockedBalance, amount: chainCheck.verifiedAmount },
            reason: updatedRecord.adminNote || 'BSC on-chain verified and approved'
          }, env);

          const notificationResult = await sendDepositSuccessNotification(updatedRecord, state, env);

          return jsonResponse({
            ok: true,
            success: true,
            deposit: updatedRecord,
            userBalance: state.balance,
            userLockedBalance: state.lockedBalance,
            notification: {
              sent: Boolean(notificationResult?.sent),
              duplicate: Boolean(notificationResult?.duplicate),
              reason: notificationResult?.sent ? null : (notificationResult?.reason || 'FAILED')
            }
          }, 200);
        } finally {
          activeAdminDepositLocks.delete(cleanDepositId);
        }
      }

      if (pathname === '/api/admin/deposits/reject' && request.method === 'POST') {
        const auth = await verifyAdminRequest(request, env);
        if (!auth.ok) return authFailResponse(auth);

        const body = await request.json().catch(() => ({}));
        const { depositId, adminNote, reason } = body;
        const cleanDepositId = String(depositId || '').trim();
        if (!cleanDepositId) {
          return jsonResponse({ ok: false, success: false, error: 'MISSING_DEPOSIT_ID', message: 'depositId is required.' }, 400);
        }
        const rejectionReason = String(reason !== undefined ? reason : (adminNote || '')).trim();
        if (rejectionReason.length < 3) {
          return jsonResponse({ ok: false, success: false, error: 'REASON_REQUIRED', message: 'Rejection reason (minimum 3 characters) is required.' }, 400);
        }

        if (activeAdminDepositLocks.has(cleanDepositId)) {
          return jsonResponse({ ok: false, success: false, error: 'REJECT_IN_PROGRESS', message: 'This deposit is currently being processed.' }, 429);
        }

        activeAdminDepositLocks.add(cleanDepositId);
        try {
          const kv = getKV(env);
          if (!kv) throw new Error('KV_NOT_BOUND');

          let record = null;
          const directRaw = await kv.get(`zenivora:deposit:${cleanDepositId}`);
          if (directRaw) {
            record = typeof directRaw === 'string' ? JSON.parse(directRaw) : directRaw;
          } else {
            const allDeposits = await getGlobalDeposits(env);
            record = allDeposits.find(d => d.id === cleanDepositId) || null;
          }
          if (!record) {
            return jsonResponse({ ok: false, success: false, error: 'DEPOSIT_NOT_FOUND', message: 'Deposit request not found.' }, 404);
          }
          if (record.status !== 'Pending Review' || record.credited) {
            return jsonResponse({ ok: false, success: false, error: 'ALREADY_PROCESSED', message: `Deposit is already in status ${record.status}.` }, 400);
          }

          const state = await getUserState(record.userId, env);
          const now = Date.now();
          const updatedRecord = {
            ...record,
            status: 'Rejected',
            updatedAt: now,
            adminNote: rejectionReason
          };

          const idx = state.deposits.findIndex(d => d.id === cleanDepositId);
          if (idx >= 0) state.deposits[idx] = updatedRecord;
          else state.deposits.unshift(updatedRecord);

          await saveUserState(record.userId, state, env);
          await saveDepositRecord(updatedRecord, env);

          await appendAuditLog({
            adminId: auth.adminId,
            authMethod: auth.authMethod,
            action: 'DEPOSIT_REJECT',
            target: `deposit:${cleanDepositId} (user:${record.userId})`,
            previousValue: { status: record.status },
            newValue: { status: 'Rejected' },
            reason: rejectionReason
          }, env);

          runInBackground(ctx, sendTelegramNotification({
            eventTitle: 'Deposit Rejected',
            requestId: updatedRecord.id,
            userId: record.userId,
            username: state.username,
            firstName: state.firstName,
            amount: updatedRecord.amount,
            txid: updatedRecord.txid,
            status: updatedRecord.status,
            note: rejectionReason,
            category: 'deposits',
            dedupKey: `deposit_status:${updatedRecord.id}:rejected`
          }, env));

          return jsonResponse({ ok: true, success: true, deposit: updatedRecord, userBalance: state.balance, userLockedBalance: state.lockedBalance || 0.00 }, 200);
        } finally {
          activeAdminDepositLocks.delete(cleanDepositId);
        }
      }

      if (pathname === '/api/admin/withdrawals' && request.method === 'GET') {
        const auth = await verifyAdminRequest(request, env);
        if (!auth.ok) return authFailResponse(auth);

        const statusFilter = (url.searchParams.get('status') || '').trim();
        const search = (url.searchParams.get('search') || '').trim().toLowerCase();
        const page = Math.max(1, parseInt(url.searchParams.get('page'), 10) || 1);
        const limit = Math.min(100, Math.max(5, parseInt(url.searchParams.get('limit'), 10) || 50));

        const all = await getGlobalWithdrawals(env);
        const statusCounts = {
          total: all.length,
          pending: all.filter(w => w.status === 'Pending').length,
          approved: all.filter(w => w.status === 'Approved').length,
          paid: all.filter(w => w.status === 'Paid').length,
          rejected: all.filter(w => w.status === 'Rejected').length
        };

        let list = all;
        if (statusFilter) {
          if (!ALLOWED_WITHDRAWAL_STATUSES.includes(statusFilter)) {
            return jsonResponse({ ok: false, success: false, error: 'INVALID_STATUS', message: `Status must be one of: ${ALLOWED_WITHDRAWAL_STATUSES.join(', ')}.` }, 400);
          }
          list = list.filter(w => w.status === statusFilter);
        }
        if (search) {
          list = list.filter(w =>
            String(w.userId || '').toLowerCase().includes(search) ||
            String(w.wallet || '').toLowerCase().includes(search) ||
            String(w.id || '').toLowerCase().includes(search) ||
            String(w.txHash || '').toLowerCase().includes(search)
          );
        }

        const total = list.length;
        const totalPages = Math.max(1, Math.ceil(total / limit));
        const safePage = Math.min(page, totalPages);
        const paged = list.slice((safePage - 1) * limit, safePage * limit);

        return jsonResponse({ ok: true, success: true, count: total, page: safePage, limit, totalPages, statusCounts, withdrawals: paged }, 200);
      }

      if (pathname === '/api/admin/withdrawals/status' && request.method === 'POST') {
        const auth = await verifyAdminRequest(request, env);
        if (!auth.ok) return authFailResponse(auth);

        const body = await request.json().catch(() => ({}));
        const { withdrawalId, status: nextStatus, txHash, adminNote, reason } = body;
        const cleanWithdrawalId = String(withdrawalId || '').trim();
        if (!cleanWithdrawalId) {
          return jsonResponse({ ok: false, success: false, error: 'MISSING_WITHDRAWAL_ID', message: 'withdrawalId is required.' }, 400);
        }
        if (!ALLOWED_WITHDRAWAL_STATUSES.includes(nextStatus)) {
          return jsonResponse({ ok: false, success: false, error: 'INVALID_STATUS', message: `Status must be one of: ${ALLOWED_WITHDRAWAL_STATUSES.join(', ')}.` }, 400);
        }
        const noteStr = String(reason !== undefined ? reason : (adminNote || '')).trim();
        if (nextStatus === 'Rejected' && noteStr.length < 3) {
          return jsonResponse({ ok: false, success: false, error: 'REASON_REQUIRED', message: 'Rejection reason (minimum 3 characters) is required.' }, 400);
        }
        const cleanTxHash = txHash !== undefined && txHash !== null ? String(txHash).trim() : '';
        if (cleanTxHash && !/^0x[a-fA-F0-9]{64}$/.test(cleanTxHash)) {
          return jsonResponse({ ok: false, success: false, error: 'INVALID_TXHASH', message: 'Invalid transaction hash. Must start with 0x and be 66 hex characters.' }, 400);
        }

        if (activeAdminWithdrawalLocks.has(cleanWithdrawalId)) {
          return jsonResponse({ ok: false, success: false, error: 'WITHDRAWAL_UPDATE_IN_PROGRESS', message: 'This withdrawal is currently being processed.' }, 429);
        }

        activeAdminWithdrawalLocks.add(cleanWithdrawalId);
        try {
          const kv = getKV(env);
          let record = null;
          const directRaw = await kv.get(`zenivora:withdrawal:${cleanWithdrawalId}`);
          if (directRaw) record = typeof directRaw === 'string' ? JSON.parse(directRaw) : directRaw;
          else record = (await getGlobalWithdrawals(env)).find(w => w.id === cleanWithdrawalId) || null;

          if (!record) {
            return jsonResponse({ ok: false, success: false, error: 'WITHDRAWAL_NOT_FOUND', message: 'Withdrawal request not found.' }, 404);
          }
          const allowedNext = WITHDRAWAL_TRANSITIONS[record.status] || [];
          if (!allowedNext.includes(nextStatus)) {
            return jsonResponse({ ok: false, success: false, error: 'INVALID_STATUS_TRANSITION', message: `Cannot change withdrawal status from ${record.status} to ${nextStatus}.` }, 400);
          }

          const state = await getUserState(record.userId, env);
          const prevBal = state.balance;
          const prevRes = state.reservedBalance;
          const now = Date.now();
          const updatedRecord = {
            ...record,
            status: nextStatus,
            txHash: cleanTxHash || (record.txHash || null),
            adminNote: noteStr || (record.adminNote || null),
            updatedAt: now,
            paidAt: nextStatus === 'Paid' ? now : (record.paidAt || null)
          };

          if (nextStatus === 'Rejected') {
            if (!updatedRecord.refunded) {
              state.balance = roundUsd(state.balance + roundUsd(updatedRecord.amount));
              state.reservedBalance = roundUsd(Math.max(0, (state.reservedBalance || 0) - roundUsd(updatedRecord.amount)));
              updatedRecord.refunded = true;
            }
          } else if (nextStatus === 'Paid') {
            state.reservedBalance = roundUsd(Math.max(0, (state.reservedBalance || 0) - roundUsd(updatedRecord.amount)));
          }

          const userIdx = state.withdrawals.findIndex(w => w.id === cleanWithdrawalId);
          if (userIdx >= 0) state.withdrawals[userIdx] = updatedRecord;
          else state.withdrawals.unshift(updatedRecord);

          await saveUserState(record.userId, state, env);
          await saveWithdrawalRecord(updatedRecord, env);

          await appendAuditLog({
            adminId: auth.adminId,
            authMethod: auth.authMethod,
            action: `WITHDRAWAL_${nextStatus.toUpperCase()}`,
            target: `withdrawal:${cleanWithdrawalId} (user:${record.userId})`,
            previousValue: { status: record.status, balance: prevBal, reservedBalance: prevRes },
            newValue: { status: nextStatus, balance: state.balance, reservedBalance: state.reservedBalance, txHash: updatedRecord.txHash },
            reason: noteStr || `Withdrawal marked ${nextStatus}`
          }, env);

          let notificationResult = null;
          if (nextStatus === 'Paid') {
            notificationResult = await sendWithdrawalSuccessPhotoNotification(updatedRecord, state, env);
          }

          return jsonResponse({
            ok: true,
            success: true,
            withdrawal: updatedRecord,
            userBalance: state.balance,
            userReservedBalance: state.reservedBalance,
            notification: notificationResult
              ? {
                  sent: Boolean(notificationResult.sent),
                  duplicate: Boolean(notificationResult.duplicate),
                  reason: notificationResult.sent ? null : (notificationResult.reason || 'FAILED')
                }
              : null
          }, 200);
        } finally {
          activeAdminWithdrawalLocks.delete(cleanWithdrawalId);
        }
      }

      if (pathname === '/api/admin/withdrawals/txhash' && request.method === 'POST') {
        const auth = await verifyAdminRequest(request, env);
        if (!auth.ok) return authFailResponse(auth);

        const body = await request.json().catch(() => ({}));
        const cleanId = String(body.withdrawalId || '').trim();
        if (!cleanId) {
          return jsonResponse({ ok: false, success: false, error: 'MISSING_WITHDRAWAL_ID', message: 'withdrawalId is required.' }, 400);
        }
        const cleanTxHash = String(body.txHash || '').trim();
        if (cleanTxHash && !/^0x[a-fA-F0-9]{64}$/.test(cleanTxHash)) {
          return jsonResponse({ ok: false, success: false, error: 'INVALID_TXHASH', message: 'Invalid transaction hash. Must start with 0x and be 66 hex characters.' }, 400);
        }

        const kv = getKV(env);
        let record = null;
        const directRaw = await kv.get(`zenivora:withdrawal:${cleanId}`);
        if (directRaw) record = typeof directRaw === 'string' ? JSON.parse(directRaw) : directRaw;
        else record = (await getGlobalWithdrawals(env)).find(w => w.id === cleanId) || null;
        if (!record) {
          return jsonResponse({ ok: false, success: false, error: 'WITHDRAWAL_NOT_FOUND', message: 'Withdrawal not found.' }, 404);
        }

        const prevHash = record.txHash || null;
        const updatedRecord = { ...record, txHash: cleanTxHash || null, updatedAt: Date.now() };
        const state = await getUserState(record.userId, env);
        const userIdx = state.withdrawals.findIndex(w => w.id === cleanId);
        if (userIdx >= 0) state.withdrawals[userIdx] = updatedRecord;
        await saveUserState(record.userId, state, env);
        await saveWithdrawalRecord(updatedRecord, env);

        await appendAuditLog({
          adminId: auth.adminId,
          authMethod: auth.authMethod,
          action: 'WITHDRAWAL_TXHASH_UPDATE',
          target: `withdrawal:${cleanId}`,
          previousValue: { txHash: prevHash },
          newValue: { txHash: updatedRecord.txHash },
          reason: 'Updated payout transaction hash'
        }, env);

        return jsonResponse({ ok: true, success: true, withdrawal: updatedRecord }, 200);
      }

      if (pathname === '/api/admin/mining-settings' && request.method === 'POST') {
        const auth = await verifyAdminRequest(request, env);
        if (!auth.ok) return authFailResponse(auth);

        const body = await request.json().catch(() => ({}));
        const cfg = await getAppConfig(env);
        const previous = { miningEnabled: cfg.miningEnabled, freeMiningReward: cfg.freeMiningReward, miningTiers: cfg.miningTiers };

        const nextMiningEnabled = body.miningEnabled !== undefined ? Boolean(body.miningEnabled) : cfg.miningEnabled;
        const nextFreeReward = body.freeMiningReward !== undefined ? Number(body.freeMiningReward) : cfg.freeMiningReward;
        if (!Number.isFinite(nextFreeReward) || nextFreeReward < 0 || nextFreeReward > 100) {
          return jsonResponse({ ok: false, success: false, error: 'INVALID_REWARD', message: 'Daily free mining amount must be between $0.00 and $100.00.' }, 400);
        }

        const miningTiers = body.miningTiers;
        if (!Array.isArray(miningTiers) || miningTiers.length === 0) {
          return jsonResponse({ ok: false, success: false, error: 'INVALID_TIERS', message: 'At least one mining tier is required.' }, 400);
        }

        const sanitizedTiers = [];
        for (let i = 0; i < miningTiers.length; i++) {
          const t = miningTiers[i] || {};
          const name = String(t.name || '').trim();
          const minAmount = Number(t.minAmount);
          const maxAmount = t.maxAmount === null || t.maxAmount === undefined || t.maxAmount === '' ? null : Number(t.maxAmount);
          const dailyRate = Number(t.dailyRate);

          if (!name) return jsonResponse({ ok: false, success: false, error: 'INVALID_TIER_NAME', message: `Tier #${i + 1} must have a name.` }, 400);
          if (!Number.isFinite(minAmount) || minAmount <= 0) return jsonResponse({ ok: false, success: false, error: 'INVALID_TIER_MIN', message: `Tier "${name}" minimum amount must be greater than 0.` }, 400);
          if (maxAmount !== null && (!Number.isFinite(maxAmount) || maxAmount <= minAmount)) return jsonResponse({ ok: false, success: false, error: 'INVALID_TIER_MAX', message: `Tier "${name}" max amount must exceed min amount.` }, 400);
          if (!Number.isFinite(dailyRate) || dailyRate <= 0 || dailyRate > 100) return jsonResponse({ ok: false, success: false, error: 'INVALID_TIER_RATE', message: `Tier "${name}" daily rate must be between 0.01% and 100%.` }, 400);

          sanitizedTiers.push({
            id: String(t.id || name.toLowerCase().replace(/[^a-z0-9]+/g, '_')).trim(),
            name,
            minAmount: roundUsd(minAmount),
            maxAmount: maxAmount !== null ? roundUsd(maxAmount) : null,
            dailyRate: Math.round(dailyRate * 100) / 100,
            enabled: t.enabled !== false
          });
        }

        const enabledSorted = sanitizedTiers.filter(t => t.enabled).sort((a, b) => a.minAmount - b.minAmount);
        for (let i = 0; i < enabledSorted.length - 1; i++) {
          const cur = enabledSorted[i];
          const next = enabledSorted[i + 1];
          if (cur.maxAmount === null || cur.maxAmount >= next.minAmount) {
            return jsonResponse({ ok: false, success: false, error: 'OVERLAPPING_TIERS', message: `Enabled tier "${cur.name}" overlaps with "${next.name}". Set non-overlapping min/max ranges.` }, 400);
          }
        }

        const updated = await saveAppConfig({
          ...cfg,
          miningEnabled: nextMiningEnabled,
          freeMiningReward: roundUsd(nextFreeReward),
          miningTiers: sanitizedTiers.sort((a, b) => a.minAmount - b.minAmount)
        }, env);

        await appendAuditLog({
          adminId: auth.adminId,
          authMethod: auth.authMethod,
          action: 'MINING_SETTINGS_UPDATE',
          target: 'config:mining',
          previousValue: previous,
          newValue: { miningEnabled: updated.miningEnabled, freeMiningReward: updated.freeMiningReward, miningTiers: updated.miningTiers },
          reason: 'Updated mining & farm configuration'
        }, env);

        return jsonResponse({ ok: true, success: true, config: updated }, 200);
      }

      if (pathname === '/api/admin/tasks' && request.method === 'GET') {
        const auth = await verifyAdminRequest(request, env);
        if (!auth.ok) return authFailResponse(auth);
        const tasks = await getTasksConfig(env);
        return jsonResponse({ ok: true, success: true, tasks }, 200);
      }

      if (pathname === '/api/admin/tasks/save' && request.method === 'POST') {
        const auth = await verifyAdminRequest(request, env);
        if (!auth.ok) return authFailResponse(auth);

        const body = await request.json().catch(() => ({}));
        const { id, title, description, reward, url: taskUrl, verificationType, chatTarget, enabled } = body;
        const cleanTitle = String(title || '').trim();
        const cleanDesc = String(description || '').trim();
        const cleanUrl = String(taskUrl || '').trim();
        const parsedReward = Number(reward);

        if (!cleanTitle) return jsonResponse({ ok: false, success: false, error: 'INVALID_TITLE', message: 'Task title is required.' }, 400);
        if (!cleanUrl || !/^https?:\/\/.+/i.test(cleanUrl)) return jsonResponse({ ok: false, success: false, error: 'INVALID_URL', message: 'Valid http/https destination URL is required.' }, 400);
        if (!Number.isFinite(parsedReward) || parsedReward < 0 || parsedReward > 100) return jsonResponse({ ok: false, success: false, error: 'INVALID_REWARD', message: 'Task reward must be between 0 and 100 USDT.' }, 400);

        const tasks = await getTasksConfig(env);
        const cleanId = id ? String(id).trim() : `task_${Date.now().toString(36)}`;
        const idx = tasks.findIndex(t => t.id === cleanId);
        const vType = ['telegram_channel', 'telegram_group', 'link_visit', 'manual'].includes(verificationType) ? verificationType : 'telegram_channel';
        const resolvedChat = String(chatTarget || extractChatTargetFromUrl(cleanUrl) || '').trim();

        if ((vType === 'telegram_channel' || vType === 'telegram_group') && !resolvedChat) {
          return jsonResponse({ ok: false, success: false, error: 'INVALID_CHAT_TARGET', message: 'A Telegram @channel/group handle or t.me link is required for Telegram verification.' }, 400);
        }

        const now = Date.now();
        const prevTask = idx >= 0 ? { ...tasks[idx] } : null;
        const savedTask = {
          id: cleanId,
          title: cleanTitle,
          description: cleanDesc,
          reward: roundUsd(parsedReward),
          url: cleanUrl,
          verificationType: vType,
          chatTarget: resolvedChat,
          enabled: enabled !== false,
          createdAt: prevTask ? prevTask.createdAt : now,
          updatedAt: now
        };

        if (idx >= 0) tasks[idx] = savedTask;
        else tasks.push(savedTask);

        const allSaved = await saveTasksConfig(tasks, env);
        await appendAuditLog({
          adminId: auth.adminId,
          authMethod: auth.authMethod,
          action: prevTask ? 'TASK_UPDATE' : 'TASK_CREATE',
          target: `task:${cleanId}`,
          previousValue: prevTask,
          newValue: savedTask,
          reason: prevTask ? `Updated task "${cleanTitle}"` : `Created task "${cleanTitle}"`
        }, env);

        return jsonResponse({ ok: true, success: true, task: savedTask, tasks: allSaved }, 200);
      }

      if (pathname === '/api/admin/tasks/delete' && request.method === 'POST') {
        const auth = await verifyAdminRequest(request, env);
        if (!auth.ok) return authFailResponse(auth);

        const body = await request.json().catch(() => ({}));
        const cleanId = String(body.id || '').trim();
        if (!cleanId) return jsonResponse({ ok: false, success: false, error: 'MISSING_TASK_ID', message: 'Task id is required.' }, 400);
        const tasks = await getTasksConfig(env);
        const existing = tasks.find(t => t.id === cleanId);
        if (!existing) return jsonResponse({ ok: false, success: false, error: 'TASK_NOT_FOUND', message: 'Task not found.' }, 404);
        const remaining = tasks.filter(t => t.id !== cleanId);
        await saveTasksConfig(remaining, env);
        await appendAuditLog({
          adminId: auth.adminId,
          authMethod: auth.authMethod,
          action: 'TASK_DELETE',
          target: `task:${cleanId}`,
          previousValue: existing,
          newValue: null,
          reason: `Deleted task "${existing.title}"`
        }, env);
        return jsonResponse({ ok: true, success: true, tasks: remaining }, 200);
      }

      if (pathname === '/api/admin/referrals' && request.method === 'GET') {
        const auth = await verifyAdminRequest(request, env);
        if (!auth.ok) return authFailResponse(auth);

        const [cfg, users] = await Promise.all([getAppConfig(env), listAllUsersFromKV(env)]);
        const totalReferralCount = users.reduce((s, u) => s + (Number(u.totalReferrals) || 0), 0);
        const totalReferralEarnings = roundUsd(users.reduce((s, u) => s + (Number(u.referralEarnings) || 0), 0));
        const referrers = users
          .filter(u => (u.totalReferrals || 0) > 0 || (u.referralEarnings || 0) > 0 || (u.referralData?.referrals?.length || 0) > 0)
          .sort((a, b) => (b.referralEarnings || 0) - (a.referralEarnings || 0) || (b.totalReferrals || 0) - (a.totalReferrals || 0))
          .slice(0, 50)
          .map(u => ({
            userId: u.userId,
            username: u.username,
            totalReferrals: u.totalReferrals || (u.referralData?.referrals?.length || 0),
            referralEarnings: roundUsd(u.referralEarnings || 0),
            referredBy: u.referralData?.referredBy || null,
            referrals: Array.isArray(u.referralData?.referrals) ? u.referralData.referrals.slice(0, 20) : []
          }));

        return jsonResponse({
          ok: true,
          success: true,
          referralRates: cfg.referralRates,
          stats: { totalReferrers: referrers.length, totalReferrals: totalReferralCount, totalReferralEarnings },
          referrers
        }, 200);
      }

      if (pathname === '/api/admin/referral-settings' && request.method === 'POST') {
        const auth = await verifyAdminRequest(request, env);
        if (!auth.ok) return authFailResponse(auth);

        const body = await request.json().catch(() => ({}));
        const rates = {
          level1: Number(body.level1),
          level2: Number(body.level2),
          level3: Number(body.level3),
          level4: Number(body.level4),
          level5: Number(body.level5)
        };
        for (const [k, v] of Object.entries(rates)) {
          if (!Number.isFinite(v) || v < 0 || v > 100) {
            return jsonResponse({ ok: false, success: false, error: 'INVALID_RATE', message: `${k} rate must be between 0% and 100%.` }, 400);
          }
          rates[k] = Math.round(v * 100) / 100;
        }
        const cfg = await getAppConfig(env);
        const prevRates = { ...cfg.referralRates };
        const updated = await saveAppConfig({ ...cfg, referralRates: rates }, env);
        await appendAuditLog({
          adminId: auth.adminId,
          authMethod: auth.authMethod,
          action: 'REFERRAL_SETTINGS_UPDATE',
          target: 'config:referrals',
          previousValue: prevRates,
          newValue: updated.referralRates,
          reason: 'Updated 5-level referral commission rates'
        }, env);
        return jsonResponse({ ok: true, success: true, referralRates: updated.referralRates }, 200);
      }

      if (pathname === '/api/admin/gifts' && request.method === 'GET') {
        const auth = await verifyAdminRequest(request, env);
        if (!auth.ok) return authFailResponse(auth);
        const gifts = await getGiftsConfig(env);
        return jsonResponse({ ok: true, success: true, gifts }, 200);
      }

      if (pathname === '/api/admin/gifts/save' && request.method === 'POST') {
        const auth = await verifyAdminRequest(request, env);
        if (!auth.ok) return authFailResponse(auth);

        const body = await request.json().catch(() => ({}));
        const { id, code: rawCode, reward, maxUses, expiresAt, enabled } = body;
        const code = String(rawCode || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
        if (!code || code.length < 3 || code.length > 32) {
          return jsonResponse({ ok: false, success: false, error: 'INVALID_CODE', message: 'Gift code must be 3–32 alphanumeric characters.' }, 400);
        }
        const parsedReward = Number(reward);
        if (!Number.isFinite(parsedReward) || parsedReward <= 0 || parsedReward > 10000) {
          return jsonResponse({ ok: false, success: false, error: 'INVALID_REWARD', message: 'Gift reward must be greater than $0.00.' }, 400);
        }
        const parsedMax = parseInt(maxUses, 10);
        if (!Number.isFinite(parsedMax) || parsedMax < 1) {
          return jsonResponse({ ok: false, success: false, error: 'INVALID_MAX_USES', message: 'Max uses must be at least 1.' }, 400);
        }
        const parsedExpiry = expiresAt ? Number(expiresAt) : null;
        if (parsedExpiry !== null && !Number.isFinite(parsedExpiry)) {
          return jsonResponse({ ok: false, success: false, error: 'INVALID_EXPIRY', message: 'Invalid expiry timestamp.' }, 400);
        }

        const gifts = await getGiftsConfig(env);
        const targetId = id ? String(id).trim() : code;
        const existingIdx = gifts.findIndex(g => g.id === targetId || g.code === code);
        const prev = existingIdx >= 0 ? { ...gifts[existingIdx] } : null;
        const now = Date.now();
        const savedGift = {
          id: prev ? prev.id : `GIFT-${now.toString(36).toUpperCase()}`,
          code,
          reward: roundUsd(parsedReward),
          maxUses: parsedMax,
          usedCount: prev ? prev.usedCount : 0,
          expiresAt: parsedExpiry,
          enabled: enabled !== false,
          redeemedBy: prev ? prev.redeemedBy : [],
          createdAt: prev ? prev.createdAt : now,
          updatedAt: now
        };
        if (existingIdx >= 0) gifts[existingIdx] = savedGift;
        else gifts.unshift(savedGift);

        const allSaved = await saveGiftsConfig(gifts, env);
        await appendAuditLog({
          adminId: auth.adminId,
          authMethod: auth.authMethod,
          action: prev ? 'GIFT_UPDATE' : 'GIFT_CREATE',
          target: `gift:${savedGift.code}`,
          previousValue: prev ? { code: prev.code, reward: prev.reward, maxUses: prev.maxUses, enabled: prev.enabled } : null,
          newValue: { code: savedGift.code, reward: savedGift.reward, maxUses: savedGift.maxUses, enabled: savedGift.enabled },
          reason: prev ? `Updated gift code ${savedGift.code}` : `Created gift code ${savedGift.code}`
        }, env);

        return jsonResponse({ ok: true, success: true, gift: savedGift, gifts: allSaved }, 200);
      }

      if (pathname === '/api/admin/gifts/delete' && request.method === 'POST') {
        const auth = await verifyAdminRequest(request, env);
        if (!auth.ok) return authFailResponse(auth);

        const body = await request.json().catch(() => ({}));
        const cleanId = String(body.id || '').trim();
        const gifts = await getGiftsConfig(env);
        const existing = gifts.find(g => g.id === cleanId || g.code === cleanId);
        if (!existing) return jsonResponse({ ok: false, success: false, error: 'GIFT_NOT_FOUND', message: 'Gift code not found.' }, 404);
        const remaining = gifts.filter(g => g.id !== existing.id);
        await saveGiftsConfig(remaining, env);
        await appendAuditLog({
          adminId: auth.adminId,
          authMethod: auth.authMethod,
          action: 'GIFT_DELETE',
          target: `gift:${existing.code}`,
          previousValue: { code: existing.code, reward: existing.reward, usedCount: existing.usedCount },
          newValue: null,
          reason: `Deleted gift code ${existing.code}`
        }, env);
        return jsonResponse({ ok: true, success: true, gifts: remaining }, 200);
      }

      if (pathname === '/api/admin/notifications/check' && request.method === 'GET') {
        const auth = await verifyAdminRequest(request, env);
        if (!auth.ok) return authFailResponse(auth);
        const verification = await verifyTelegramNotificationChannel(env);
        return jsonResponse({ ok: true, success: true, verification }, 200);
      }

      if (pathname === '/api/admin/notifications/resolve-chat' && request.method === 'POST') {
        const auth = await verifyAdminRequest(request, env);
        if (!auth.ok) return authFailResponse(auth);
        const body = await request.json().catch(() => ({}));
        const result = await resolveTelegramChannelChatInfo(body.channel || body.username || '@zenivorapay', env);
        return jsonResponse({
          ok: result.ok,
          success: result.ok,
          ...result
        }, result.ok ? 200 : (result.status || 400));
      }

      if (pathname === '/api/admin/settings' && request.method === 'GET') {
        const auth = await verifyAdminRequest(request, env);
        if (!auth.ok) return authFailResponse(auth);

        const cfg = await getAppConfig(env);
        const rawChatId = resolveNotificationChatId(env);
        const parsedMinConf = parseInt(env?.BSC_MIN_CONFIRMATIONS, 10);
        const verifyTelegram = url.searchParams.get('verifyTelegram') === '1';
        const telegramVerification = verifyTelegram ? await verifyTelegramNotificationChannel(env) : null;
        return jsonResponse({
          ok: true,
          success: true,
          config: cfg,
          integrations: {
            telegramBotConfigured: Boolean(resolveTelegramBotToken(env)),
            notificationChatConfigured: Boolean(rawChatId),
            notificationChatMasked: rawChatId ? `${rawChatId.slice(0, 3)}***${rawChatId.slice(-2)}` : '',
            adminIdsCount: getConfiguredAdminIds(env).length,
            bscMinConfirmations: Math.max(1, Number.isFinite(parsedMinConf) ? parsedMinConf : DEFAULT_BSC_MIN_CONFIRMATIONS),
            telegramVerification
          }
        }, 200);
      }

      if (pathname === '/api/admin/settings' && request.method === 'POST') {
        const auth = await verifyAdminRequest(request, env);
        if (!auth.ok) return authFailResponse(auth);

        const cfg = await getAppConfig(env);
        const body = await request.json().catch(() => ({}));
        const nextMinDep = body.minDeposit !== undefined ? Number(body.minDeposit) : cfg.minDeposit;
        const nextMinWd = body.minWithdrawal !== undefined ? Number(body.minWithdrawal) : cfg.minWithdrawal;
        const nextFeeWd = body.withdrawalFee !== undefined ? Number(body.withdrawalFee) : cfg.withdrawalFee;
        const nextAddress = body.depositAddress !== undefined ? String(body.depositAddress).trim() : cfg.depositAddress;

        if (!Number.isFinite(nextMinDep) || nextMinDep <= 0) return jsonResponse({ ok: false, success: false, error: 'INVALID_MIN_DEPOSIT', message: 'Minimum deposit must exceed $0.00.' }, 400);
        if (!Number.isFinite(nextMinWd) || nextMinWd <= 0) return jsonResponse({ ok: false, success: false, error: 'INVALID_MIN_WITHDRAWAL', message: 'Minimum withdrawal must exceed $0.00.' }, 400);
        if (!Number.isFinite(nextFeeWd) || nextFeeWd < 0) return jsonResponse({ ok: false, success: false, error: 'INVALID_WITHDRAWAL_FEE', message: 'Withdrawal fee cannot be negative.' }, 400);
        if (!/^0x[a-fA-F0-9]{40}$/.test(nextAddress)) return jsonResponse({ ok: false, success: false, error: 'INVALID_DEPOSIT_ADDRESS', message: 'Deposit BEP20 address must be valid 42-char 0x address.' }, 400);

        const prevSnapshot = {
          maintenanceMode: cfg.maintenanceMode,
          minDeposit: cfg.minDeposit,
          minWithdrawal: cfg.minWithdrawal,
          withdrawalFee: cfg.withdrawalFee,
          depositAddress: cfg.depositAddress,
          payoutChannelUrl: cfg.payoutChannelUrl,
          supportUrl: cfg.supportUrl
        };

        const updated = await saveAppConfig({
          ...cfg,
          maintenanceMode: body.maintenanceMode !== undefined ? Boolean(body.maintenanceMode) : cfg.maintenanceMode,
          maintenanceMessage: body.maintenanceMessage !== undefined ? String(body.maintenanceMessage).trim() : cfg.maintenanceMessage,
          minDeposit: roundUsd(nextMinDep),
          minWithdrawal: roundUsd(nextMinWd),
          withdrawalFee: roundUsd(nextFeeWd),
          depositAddress: nextAddress,
          payoutChannelUrl: body.payoutChannelUrl !== undefined ? String(body.payoutChannelUrl).trim() : cfg.payoutChannelUrl,
          supportUrl: body.supportUrl !== undefined ? String(body.supportUrl).trim() : cfg.supportUrl,
          telegramNotifications: body.telegramNotifications && typeof body.telegramNotifications === 'object'
            ? {
                deposits: body.telegramNotifications.deposits !== false,
                withdrawals: body.telegramNotifications.withdrawals !== false,
                adminActions: body.telegramNotifications.adminActions !== false
              }
            : cfg.telegramNotifications
        }, env);

        await appendAuditLog({
          adminId: auth.adminId,
          authMethod: auth.authMethod,
          action: 'APP_SETTINGS_UPDATE',
          target: 'config:app',
          previousValue: prevSnapshot,
          newValue: {
            maintenanceMode: updated.maintenanceMode,
            minDeposit: updated.minDeposit,
            minWithdrawal: updated.minWithdrawal,
            withdrawalFee: updated.withdrawalFee,
            depositAddress: updated.depositAddress,
            payoutChannelUrl: updated.payoutChannelUrl,
            supportUrl: updated.supportUrl
          },
          reason: 'Updated global application settings'
        }, env);

        return jsonResponse({ ok: true, success: true, config: updated }, 200);
      }

      if (pathname === '/api/admin/announcements' && request.method === 'GET') {
        const auth = await verifyAdminRequest(request, env);
        if (!auth.ok) return authFailResponse(auth);
        const cfg = await getAppConfig(env);
        return jsonResponse({ ok: true, success: true, announcement: cfg.announcement }, 200);
      }

      if (pathname === '/api/admin/announcements/save' && request.method === 'POST') {
        const auth = await verifyAdminRequest(request, env);
        if (!auth.ok) return authFailResponse(auth);

        const body = await request.json().catch(() => ({}));
        const cleanText = String(body.text || '').trim();
        if (body.published && !cleanText) {
          return jsonResponse({ ok: false, success: false, error: 'TEXT_REQUIRED', message: 'Announcement text is required before publishing.' }, 400);
        }
        const cfg = await getAppConfig(env);
        const prevAnn = { ...cfg.announcement };
        const nextAnn = {
          title: String(body.title || '').trim(),
          text: cleanText,
          published: Boolean(body.published),
          expiresAt: body.expiresAt ? Number(body.expiresAt) : null,
          updatedAt: Date.now()
        };
        await saveAppConfig({ ...cfg, announcement: nextAnn }, env);
        await appendAuditLog({
          adminId: auth.adminId,
          authMethod: auth.authMethod,
          action: nextAnn.published ? 'ANNOUNCEMENT_PUBLISH' : 'ANNOUNCEMENT_UNPUBLISH',
          target: 'config:announcement',
          previousValue: prevAnn,
          newValue: nextAnn,
          reason: nextAnn.published ? 'Published announcement banner' : 'Unpublished/saved announcement'
        }, env);
        return jsonResponse({ ok: true, success: true, announcement: nextAnn }, 200);
      }

      if (pathname === '/api/admin/audit-logs' && request.method === 'GET') {
        const auth = await verifyAdminRequest(request, env);
        if (!auth.ok) return authFailResponse(auth);

        const actionFilter = String(url.searchParams.get('action') || '').trim().toUpperCase();
        const adminFilter = String(url.searchParams.get('adminId') || '').trim().toLowerCase();
        const fromDate = url.searchParams.get('fromDate') ? Date.parse(String(url.searchParams.get('fromDate'))) : null;
        const toDate = url.searchParams.get('toDate') ? Date.parse(String(url.searchParams.get('toDate'))) : null;
        const page = Math.max(1, parseInt(url.searchParams.get('page'), 10) || 1);
        const limit = Math.min(100, Math.max(5, parseInt(url.searchParams.get('limit'), 10) || 25));

        let logs = await getAuditLogs(env);
        if (actionFilter) logs = logs.filter(l => String(l.action || '').toUpperCase().includes(actionFilter));
        if (adminFilter) logs = logs.filter(l => String(l.adminId || '').toLowerCase().includes(adminFilter));
        if (fromDate && Number.isFinite(fromDate)) logs = logs.filter(l => (Number(l.timestamp) || 0) >= fromDate);
        if (toDate && Number.isFinite(toDate)) logs = logs.filter(l => (Number(l.timestamp) || 0) <= (toDate + 86399999));

        const total = logs.length;
        const totalPages = Math.max(1, Math.ceil(total / limit));
        const safePage = Math.min(page, totalPages);
        const paged = logs.slice((safePage - 1) * limit, safePage * limit);

        return jsonResponse({ ok: true, success: true, total, page: safePage, limit, totalPages, logs: paged }, 200);
      }

      // Pass through to assets if on Cloudflare Pages
      if (env?.ASSETS?.fetch) {
        return env.ASSETS.fetch(request);
      }

      return jsonResponse({ success: false, error: 'NOT_FOUND', message: 'Endpoint not found' }, 404);
    } catch (unhandledError) {
      return jsonResponse({
        success: false,
        status: 'SERVER_ERROR',
        error: 'SERVER_ERROR',
        message: 'Worker execution error',
        details: String(unhandledError && unhandledError.message ? unhandledError.message : unhandledError)
      }, 500);
    }
  },

  async scheduled(event, env, ctx) {
    const task = processMatureDeposits(env).catch(err => {
      console.error('[Scheduled Deposit Unlock Error]:', err);
    });
    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(task);
    } else {
      await task;
    }
  }
};
