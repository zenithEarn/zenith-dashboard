import express from 'express';
import crypto from 'crypto';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

// Load .env file automatically in Node.js 22 if present
try {
  if (typeof process.loadEnvFile === 'function') {
    process.loadEnvFile();
  }
} catch (e) {
  // Optional .env file
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;

// CORS & Preflight middleware for Telegram Mini App / cross-origin webviews
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.header(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, X-Requested-With, X-Admin-Secret, X-Telegram-Init-Data'
  );
  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  next();
});

app.use(express.json({ limit: '1mb' }));
app.use(express.static(__dirname));
app.get('/assets/withdraw-success-banner.jpg', (req, res) => {
  const publicBannerPath = path.join(__dirname, 'public', 'assets', 'withdraw-success-banner.jpg');
  const fallbackBannerPath = path.join(__dirname, 'src', 'assets', 'images', 'withdraw_success_banner_1796807473645.jpg');
  const targetPath = fs.existsSync(publicBannerPath) ? publicBannerPath : fallbackBannerPath;
  if (!fs.existsSync(targetPath)) {
    return res.status(404).json({ ok: false, error: 'ASSET_NOT_FOUND' });
  }
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(targetPath);
});
app.get('/assets/deposit-success-banner.jpg', (req, res) => {
  const publicBannerPath = path.join(__dirname, 'public', 'assets', 'deposit-success-banner.jpg');
  const fallbackBannerPath = path.join(__dirname, 'src', 'assets', 'images', 'deposit_success_banner_1796808224596.jpg');
  const targetPath = fs.existsSync(publicBannerPath) ? publicBannerPath : fallbackBannerPath;
  if (!fs.existsSync(targetPath)) {
    return res.status(404).json({ ok: false, error: 'ASSET_NOT_FOUND' });
  }
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(targetPath);
});

// Default official Telegram tasks (used only for initial seed; never recreates removed tasks)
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

const DB_FILE = path.join(__dirname, 'user_store_db.json');

// Persistent user state store with disk backup
const userStore = new Map();
try {
  if (fs.existsSync(DB_FILE)) {
    const raw = fs.readFileSync(DB_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      Object.keys(parsed).forEach(uid => {
        userStore.set(uid, parsed[uid]);
      });
    }
  }
} catch (e) {
  console.warn('Could not load user_store_db.json:', e.message);
}

function getCanonicalUserKey(userId) {
  const cleanId = String(userId || '').trim().replace(/^tg_/, '').replace(/_tg$/, '');
  return `zenivora:user:${cleanId}`;
}

function cleanUserIdStr(userId) {
  return String(userId || '').trim().replace(/^tg_/, '').replace(/_tg$/, '');
}

function loadDiskStore() {
  if (fs.existsSync(DB_FILE)) {
    try {
      const raw = fs.readFileSync(DB_FILE, 'utf8');
      return JSON.parse(raw) || {};
    } catch (e) {
      console.warn('Could not read user_store_db.json:', e.message);
    }
  }
  return {};
}

function writeDiskStore(data) {
  try {
    fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2), 'utf8');
  } catch (e) {
    console.error('Failed to write user_store_db.json:', e.message);
    throw new Error('Failed to persist user state to disk');
  }
}

const FREE_MINING_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const FREE_MINING_REWARD = 0.01;
const freeMiningClaimLocks = new Set();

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
const withdrawalRequestLocks = new Set();
const telegramNotifyInFlight = new Set();
const sentTelegramNotifyKeys = new Set();

const SHARED_DEPOSIT_ADDRESS = '0x3cCe1f7643f8FbB427c2439e712FA95550178Cf1';
const BSC_USDT_CONTRACT = '0x55d398326f99059ff775485246999027b3197955';
const ERC20_TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const MIN_DEPOSIT_AMOUNT = 3.00;
const DEPOSIT_LOCK_MS = 120 * 60 * 60 * 1000;
const DEFAULT_BSC_RPC_URL = 'https://bsc-dataseed.binance.org';
const DEFAULT_BSC_MIN_CONFIRMATIONS = 3;
const DEPOSIT_INDEX_KEY = 'zenivora:deposits:index';
const ALLOWED_DEPOSIT_STATUSES = ['Pending Review', 'Locked (120h)', 'Completed', 'Rejected'];
const depositTxLocks = new Set();
const depositUnlockLocks = new Set();
const adminDepositLocks = new Set();
const adminWithdrawalLocks = new Set();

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

function getDefaultAppConfig() {
  const envMinW = parseFloat(process.env.MIN_WITHDRAW_AMOUNT);
  const envFeeW = parseFloat(process.env.WITHDRAW_FEE);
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

function getAppConfig() {
  const disk = loadDiskStore();
  const saved = disk[APP_CONFIG_KEY];
  const base = getDefaultAppConfig();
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
}

function saveAppConfig(nextConfig) {
  const disk = loadDiskStore();
  disk[APP_CONFIG_KEY] = {
    ...nextConfig,
    updatedAt: Date.now()
  };
  writeDiskStore(disk);
  return disk[APP_CONFIG_KEY];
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

function getTasksConfig() {
  const disk = loadDiskStore();
  if (!Array.isArray(disk[TASKS_CONFIG_KEY])) {
    const seeded = INITIAL_TASKS.map(t => ({ ...t }));
    disk[TASKS_CONFIG_KEY] = seeded;
    writeDiskStore(disk);
    return seeded;
  }
  return normalizeTaskList(disk[TASKS_CONFIG_KEY]);
}

function saveTasksConfig(list) {
  const disk = loadDiskStore();
  const normalized = normalizeTaskList(list);
  disk[TASKS_CONFIG_KEY] = normalized;
  writeDiskStore(disk);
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

function getGiftsConfig() {
  const disk = loadDiskStore();
  return normalizeGiftList(disk[GIFTS_CONFIG_KEY]);
}

function saveGiftsConfig(list) {
  const disk = loadDiskStore();
  const normalized = normalizeGiftList(list);
  disk[GIFTS_CONFIG_KEY] = normalized;
  writeDiskStore(disk);
  return normalized;
}

function getAuditLogs() {
  const disk = loadDiskStore();
  if (!Array.isArray(disk[AUDIT_LOG_KEY])) return [];
  return disk[AUDIT_LOG_KEY]
    .filter(item => item && typeof item === 'object')
    .sort((a, b) => (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0));
}

function appendAuditLog({ adminId, authMethod, action, target, previousValue, newValue, reason }) {
  const disk = loadDiskStore();
  const current = Array.isArray(disk[AUDIT_LOG_KEY]) ? disk[AUDIT_LOG_KEY] : [];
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
  disk[AUDIT_LOG_KEY] = current;
  writeDiskStore(disk);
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

function getWithdrawalConfig(appConfig) {
  const cfg = appConfig || getAppConfig();
  return {
    minWithdrawal: cfg.minWithdrawal,
    withdrawalFee: cfg.withdrawalFee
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

function getConfiguredAdminIds() {
  const rawIds = process.env.ADMIN_TELEGRAM_IDS ?? process.env.ADMIN_TELEGRAM_ID ?? '';
  return String(rawIds)
    .split(/[\s,;'"\[\]{}]+/)
    .map(s => cleanUserIdStr(s))
    .filter(s => /^\d+$/.test(s));
}

function verifyTelegramInitData(initDataRaw, botToken) {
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

    const secretKey = crypto.createHmac('sha256', 'WebAppData').update(token).digest();
    const computedHash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');

    if (!safeTimingEqual(computedHash.toLowerCase(), hash.toLowerCase())) {
      return { ok: false, reason: 'HASH_MISMATCH' };
    }

    const userRaw = params.get('user');
    let user = null;
    if (userRaw) {
      user = JSON.parse(userRaw);
    }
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

function verifyAdminRequest(req) {
  const configuredSecret = (process.env.ADMIN_SECRET || '').trim();
  const botToken = (process.env.TELEGRAM_BOT_TOKEN || process.env.BOT_TOKEN || '').trim().replace(/^["']+|["']+$/g, '');
  const adminIds = getConfiguredAdminIds();

  if (!configuredSecret && !(botToken && adminIds.length > 0)) {
    return {
      ok: false,
      status: 503,
      error: 'ADMIN_NOT_CONFIGURED',
      message: 'Neither ADMIN_SECRET nor ADMIN_TELEGRAM_IDS is configured on the server.',
      telegramCheckReason: !botToken ? 'MISSING_BOT_TOKEN' : 'MISSING_ADMIN_IDS'
    };
  }

  const initDataHeader = req.headers['x-telegram-init-data'];
  let verifiedTgUser = null;
  let telegramCheckReason = initDataHeader ? 'OK' : 'NO_INIT_DATA';
  if (initDataHeader) {
    if (!botToken) {
      telegramCheckReason = 'MISSING_BOT_TOKEN';
    } else {
      const tgCheck = verifyTelegramInitData(initDataHeader, botToken);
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

  const headerSecret = req.headers['x-admin-secret'];
  const authHeader = req.headers.authorization || '';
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

async function verifyTelegramMembership(channelUsername, userId) {
  const botToken = process.env.TELEGRAM_BOT_TOKEN || process.env.BOT_TOKEN;
  if (!botToken) {
    console.warn('[Telegram Task] TELEGRAM_BOT_TOKEN not configured on server.');
    return {
      status: 'CONFIG_ERROR',
      error: 'CONFIG_ERROR',
      message: 'Server secret TELEGRAM_BOT_TOKEN is not configured.'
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

function resolveTelegramBotToken() {
  return String(process.env.TELEGRAM_BOT_TOKEN || process.env.BOT_TOKEN || '')
    .trim()
    .replace(/^["']+|["']+$/g, '')
    .trim();
}

function resolveNotificationChatId() {
  const raw = String(
    process.env.TELEGRAM_NOTIFICATION_CHAT_ID ||
    process.env.TELEGRAM_ADMIN_CHAT_ID ||
    process.env.NOTIFICATION_CHANNEL_ID ||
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

async function verifyTelegramNotificationChannel() {
  const botToken = resolveTelegramBotToken();
  const chatId = resolveNotificationChatId();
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
}) {
  const cfg = getAppConfig();
  if (category === 'deposits' && cfg.telegramNotifications?.deposits === false) {
    return { sent: false, reason: 'DISABLED_BY_SETTINGS' };
  }
  if (category === 'withdrawals' && cfg.telegramNotifications?.withdrawals === false) {
    return { sent: false, reason: 'DISABLED_BY_SETTINGS' };
  }
  if (category === 'admin' && cfg.telegramNotifications?.adminActions === false) {
    return { sent: false, reason: 'DISABLED_BY_SETTINGS' };
  }

  const botToken = resolveTelegramBotToken();
  const chatId = resolveNotificationChatId();
  if (!botToken || !chatId) {
    const missingReason = !botToken ? 'MISSING_BOT_TOKEN' : 'MISSING_NOTIFICATION_CHAT_ID';
    console.warn('[Telegram Notification Skipped]:', missingReason);
    return { sent: false, reason: missingReason };
  }

  const cleanDedupKey = dedupKey ? String(dedupKey).trim() : '';
  if (cleanDedupKey) {
    const disk = loadDiskStore();
    if (telegramNotifyInFlight.has(cleanDedupKey) || sentTelegramNotifyKeys.has(cleanDedupKey) || disk[`zenivora:notify:${cleanDedupKey}`]) {
      sentTelegramNotifyKeys.add(cleanDedupKey);
      return { sent: false, duplicate: true, reason: 'ALREADY_SENT' };
    }
    telegramNotifyInFlight.add(cleanDedupKey);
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
      try {
        const freshDisk = loadDiskStore();
        freshDisk[`zenivora:notify:${cleanDedupKey}`] = {
          sentAt: Date.now(),
          messageId: tgData.result?.message_id || null
        };
        writeDiskStore(freshDisk);
      } catch (e) {}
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
      telegramNotifyInFlight.delete(cleanDedupKey);
    }
  }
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

async function resolveTelegramChannelChatInfo(rawChannel) {
  const botToken = resolveTelegramBotToken();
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

function getWithdrawSuccessBannerBytes() {
  const publicBannerPath = path.join(__dirname, 'public', 'assets', 'withdraw-success-banner.jpg');
  const fallbackBannerPath = path.join(__dirname, 'src', 'assets', 'images', 'withdraw_success_banner_1796807473645.jpg');
  if (fs.existsSync(publicBannerPath)) {
    return fs.readFileSync(publicBannerPath);
  }
  if (fs.existsSync(fallbackBannerPath)) {
    return fs.readFileSync(fallbackBannerPath);
  }
  return null;
}

function getDepositSuccessBannerBytes() {
  const publicBannerPath = path.join(__dirname, 'public', 'assets', 'deposit-success-banner.jpg');
  const fallbackBannerPath = path.join(__dirname, 'src', 'assets', 'images', 'deposit_success_banner_1796808224596.jpg');
  if (fs.existsSync(publicBannerPath)) {
    return fs.readFileSync(publicBannerPath);
  }
  if (fs.existsSync(fallbackBannerPath)) {
    return fs.readFileSync(fallbackBannerPath);
  }
  return null;
}

async function sendWithdrawalSuccessPhotoNotification(updatedRecord, state) {
  if (!updatedRecord || updatedRecord.status !== 'Paid') {
    return { sent: false, reason: 'NOT_PAID_STATUS' };
  }

  const cfg = getAppConfig();
  if (cfg.telegramNotifications?.withdrawals === false) {
    return { sent: false, reason: 'DISABLED_BY_SETTINGS' };
  }

  const botToken = resolveTelegramBotToken();
  const chatId = resolveNotificationChatId();
  if (!botToken || !chatId) {
    const missingReason = !botToken ? 'MISSING_BOT_TOKEN' : 'MISSING_NOTIFICATION_CHAT_ID';
    console.warn('[Telegram Withdraw Photo Skipped]:', missingReason);
    return { sent: false, reason: missingReason };
  }

  const cleanDedupKey = `withdrawal_paid:${String(updatedRecord.id).trim()}`;
  const disk = loadDiskStore();
  if (telegramNotifyInFlight.has(cleanDedupKey) || sentTelegramNotifyKeys.has(cleanDedupKey) || disk[`zenivora:notify:${cleanDedupKey}`]) {
    sentTelegramNotifyKeys.add(cleanDedupKey);
    return { sent: false, duplicate: true, reason: 'ALREADY_SENT' };
  }
  telegramNotifyInFlight.add(cleanDedupKey);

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
    const imageBuffer = getWithdrawSuccessBannerBytes();
    if (!imageBuffer || imageBuffer.length === 0) {
      return { sent: false, reason: 'MISSING_BANNER_ASSET' };
    }

    const form = new FormData();
    form.append('chat_id', chatId);
    form.append('photo', new Blob([imageBuffer], { type: 'image/jpeg' }), 'withdraw-success-banner.jpg');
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
    try {
      const freshDisk = loadDiskStore();
      freshDisk[`zenivora:notify:${cleanDedupKey}`] = {
        sentAt: Date.now(),
        messageId: tgData.result?.message_id || null
      };
      writeDiskStore(freshDisk);
    } catch (e) {}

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
    telegramNotifyInFlight.delete(cleanDedupKey);
  }
}

async function sendDepositSuccessNotification(updatedRecord, state) {
  if (!updatedRecord || !updatedRecord.credited) {
    return { sent: false, reason: 'NOT_CREDITED' };
  }

  const cfg = getAppConfig();
  if (cfg.telegramNotifications?.deposits === false) {
    return { sent: false, reason: 'DISABLED_BY_SETTINGS' };
  }

  const botToken = resolveTelegramBotToken();
  const chatId = resolveNotificationChatId();
  if (!botToken || !chatId) {
    const missingReason = !botToken ? 'MISSING_BOT_TOKEN' : 'MISSING_NOTIFICATION_CHAT_ID';
    console.warn('[Telegram Deposit Success Skipped]:', missingReason);
    return { sent: false, reason: missingReason };
  }

  const cleanIdKey = `deposit_approved:${String(updatedRecord.id).trim()}`;
  const cleanTxKey = updatedRecord.txid ? `deposit_approved_tx:${String(updatedRecord.txid).trim().toLowerCase()}` : '';
  const dedupKeys = cleanTxKey ? [cleanIdKey, cleanTxKey] : [cleanIdKey];
  const disk = loadDiskStore();

  for (const key of dedupKeys) {
    if (telegramNotifyInFlight.has(key) || sentTelegramNotifyKeys.has(key) || disk[`zenivora:notify:${key}`]) {
      sentTelegramNotifyKeys.add(key);
      return { sent: false, duplicate: true, reason: 'ALREADY_SENT' };
    }
  }
  dedupKeys.forEach(k => telegramNotifyInFlight.add(k));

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
    const imageBuffer = getDepositSuccessBannerBytes();
    if (!imageBuffer || imageBuffer.length === 0) {
      return { sent: false, reason: 'MISSING_BANNER_ASSET' };
    }

    const form = new FormData();
    form.append('chat_id', chatId);
    form.append('photo', new Blob([imageBuffer], { type: 'image/jpeg' }), 'deposit-success-banner.jpg');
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

    const receiptPayload = {
      sentAt: Date.now(),
      messageId: tgData.result?.message_id || null
    };
    try {
      const freshDisk = loadDiskStore();
      for (const key of dedupKeys) {
        sentTelegramNotifyKeys.add(key);
        freshDisk[`zenivora:notify:${key}`] = receiptPayload;
      }
      writeDiskStore(freshDisk);
    } catch (e) {
      dedupKeys.forEach(key => sentTelegramNotifyKeys.add(key));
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
    dedupKeys.forEach(k => telegramNotifyInFlight.delete(k));
  }
}

async function verifyBscUsdtDepositOnChain(txid, expectedAmount, expectedDepositAddress = SHARED_DEPOSIT_ADDRESS) {
  const rpcUrl = (process.env.BSC_RPC_URL || DEFAULT_BSC_RPC_URL).trim();
  const minConfirmations = Math.max(1, parseInt(process.env.BSC_MIN_CONFIRMATIONS, 10) || DEFAULT_BSC_MIN_CONFIRMATIONS);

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
  const state = rawState && typeof rawState === 'object' ? rawState : {};
  const claimedTasks = Array.isArray(state.claimedTasks) ? [...state.claimedTasks] : [];
  const tasks = state.tasks && typeof state.tasks === 'object' ? { ...state.tasks } : {};
  if (!tasks.task_channel) tasks.task_channel = { verified: false, claimed: false };
  if (!tasks.task_group) tasks.task_group = { verified: false, claimed: false };
  Object.keys(tasks).forEach(tId => {
    if (tasks[tId]?.claimed && !claimedTasks.includes(tId)) {
      claimedTasks.push(tId);
    }
  });

  const rewardHistory = Array.isArray(state.rewardHistory) ? state.rewardHistory : [];
  const computedMining = rewardHistory
    .filter(r => r && (r.type === 'free_mining' || r.taskId === 'free_mining'))
    .reduce((acc, r) => acc + (Number(r.amount) || 0), 0);

  return {
    userId: cleanId,
    username: state.username ? String(state.username).replace(/^@/, '') : null,
    firstName: state.firstName ? String(state.firstName) : null,
    status: state.status === 'suspended' ? 'suspended' : 'active',
    miningDisabled: Boolean(state.miningDisabled),
    balance: roundUsd(typeof state.balance === 'number' ? state.balance : (parseFloat(state.balance) || 0.00)),
    lockedBalance: roundUsd(typeof state.lockedBalance === 'number' ? state.lockedBalance : (parseFloat(state.lockedBalance) || 0.00)),
    reservedBalance: roundUsd(typeof state.reservedBalance === 'number' ? state.reservedBalance : (parseFloat(state.reservedBalance) || 0.00)),
    totalEarned: roundUsd(typeof state.totalEarned === 'number' ? state.totalEarned : (parseFloat(state.totalEarned) || 0.00)),
    miningEarnings: roundUsd(typeof state.miningEarnings === 'number' ? state.miningEarnings : computedMining),
    referralEarnings: roundUsd(typeof state.referralEarnings === 'number' ? state.referralEarnings : 0.00),
    totalReferrals: typeof state.totalReferrals === 'number' ? state.totalReferrals : (parseInt(state.totalReferrals, 10) || 0),
    miningPower: typeof state.miningPower === 'number' ? state.miningPower : (parseFloat(state.miningPower) || 0.00),
    wallet: state.wallet || null,
    createdAt: Number(state.createdAt || state.created_at) || Date.now(),
    nextFreeMiningClaimAt: typeof state.nextFreeMiningClaimAt === 'number' ? state.nextFreeMiningClaimAt : null,
    lastFreeMiningClaimAt: typeof state.lastFreeMiningClaimAt === 'number' ? state.lastFreeMiningClaimAt : null,
    claimedTasks,
    rewardHistory,
    balanceAdjustments: Array.isArray(state.balanceAdjustments) ? state.balanceAdjustments : [],
    redeemedGiftCodes: Array.isArray(state.redeemedGiftCodes) ? state.redeemedGiftCodes : [],
    withdrawals: normalizeWithdrawals(state.withdrawals),
    deposits: normalizeDeposits(state.deposits),
    referralData: state.referralData || { referredBy: null, referrals: [] },
    tasks
  };
}

function getUserState(userId, options = {}) {
  const cleanId = cleanUserIdStr(userId);
  if (!cleanId || cleanId === 'anonymous' || cleanId === 'undefined' || cleanId === 'null') {
    throw new Error('INVALID_USER_ID: Valid Telegram user ID is required.');
  }

  const kvKey = getCanonicalUserKey(cleanId);
  const disk = loadDiskStore();
  let existing = disk[kvKey] || disk[cleanId];
  let created = false;

  if (!existing) {
    created = true;
    existing = {
      userId: cleanId,
      username: options.username ? String(options.username).replace(/^@/, '') : null,
      firstName: options.firstName ? String(options.firstName) : null,
      status: 'active',
      miningDisabled: false,
      balance: 0.00,
      lockedBalance: 0.00,
      reservedBalance: 0.00,
      totalEarned: 0.00,
      miningEarnings: 0.00,
      referralEarnings: 0.00,
      totalReferrals: 0,
      miningPower: 0.00,
      wallet: null,
      createdAt: Date.now(),
      nextFreeMiningClaimAt: null,
      lastFreeMiningClaimAt: null,
      claimedTasks: [],
      rewardHistory: [],
      balanceAdjustments: [],
      redeemedGiftCodes: [],
      withdrawals: [],
      deposits: [],
      referralData: { referredBy: null, referrals: [] },
      tasks: {
        task_channel: { verified: false, claimed: false },
        task_group: { verified: false, claimed: false }
      }
    };
  }

  const hydrated = hydrateUserState(existing, cleanId);
  if (created || !disk[kvKey]) {
    disk[kvKey] = hydrated;
    disk[cleanId] = hydrated;
    const idx = Array.isArray(disk[USER_INDEX_KEY]) ? disk[USER_INDEX_KEY] : [];
    if (!idx.includes(cleanId)) {
      idx.push(cleanId);
      disk[USER_INDEX_KEY] = idx;
    }
    writeDiskStore(disk);
  }
  return hydrated;
}

function saveUserState(userId, state) {
  const cleanId = cleanUserIdStr(userId);
  if (!cleanId || cleanId === 'anonymous' || cleanId === 'undefined' || cleanId === 'null') {
    throw new Error('INVALID_USER_ID: Valid Telegram user ID is required.');
  }

  const kvKey = getCanonicalUserKey(cleanId);
  const disk = loadDiskStore();
  const normalized = hydrateUserState(state, cleanId);

  disk[kvKey] = normalized;
  disk[cleanId] = normalized;
  const idx = Array.isArray(disk[USER_INDEX_KEY]) ? disk[USER_INDEX_KEY] : [];
  if (!idx.includes(cleanId)) {
    idx.push(cleanId);
    disk[USER_INDEX_KEY] = idx;
  }
  writeDiskStore(disk);
  return normalized;
}

function listAllUsersFromDisk() {
  const disk = loadDiskStore();
  const byId = new Map();
  const keys = Object.keys(disk);

  // Prefer canonical zenivora:user:<id> keys first
  keys.forEach(k => {
    if (k.startsWith('zenivora:user:')) {
      const uid = cleanUserIdStr(k.slice('zenivora:user:'.length));
      if (!uid || uid === 'anonymous' || uid === 'undefined' || uid === 'null') return;
      const val = disk[k];
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        byId.set(uid, hydrateUserState(val, uid));
      }
    }
  });

  // Include legacy bare ID entries if not already loaded
  keys.forEach(k => {
    if (k.startsWith('zenivora:')) return;
    const val = disk[k];
    if (val && typeof val === 'object' && !Array.isArray(val) && ('balance' in val || 'userId' in val || 'tasks' in val)) {
      const uid = cleanUserIdStr(val.userId || k);
      if (!uid || uid === 'anonymous' || uid === 'undefined' || uid === 'null') return;
      if (!byId.has(uid)) {
        byId.set(uid, hydrateUserState(val, uid));
      }
    }
  });

  return Array.from(byId.values()).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

function syncUserProfileFromHeaders(req, state) {
  const initDataHeader = req.headers['x-telegram-init-data'] || req.body?.initData;
  const botToken = (process.env.TELEGRAM_BOT_TOKEN || process.env.BOT_TOKEN || '').trim();
  if (!initDataHeader || !botToken) return false;
  const tg = verifyTelegramInitData(initDataHeader, botToken);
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
  if (changed) saveUserState(state.userId, state);
  return changed;
}

function getGlobalWithdrawals() {
  const disk = loadDiskStore();
  return normalizeWithdrawals(disk[WITHDRAWAL_INDEX_KEY]);
}

function upsertGlobalWithdrawal(record) {
  const disk = loadDiskStore();
  const list = normalizeWithdrawals(disk[WITHDRAWAL_INDEX_KEY]);
  const idx = list.findIndex(item => item.id === record.id);
  if (idx >= 0) {
    list[idx] = record;
  } else {
    list.unshift(record);
  }
  disk[WITHDRAWAL_INDEX_KEY] = list;
  writeDiskStore(disk);
}

function getGlobalDeposits() {
  const disk = loadDiskStore();
  return normalizeDeposits(disk[DEPOSIT_INDEX_KEY]);
}

function upsertGlobalDeposit(record) {
  const disk = loadDiskStore();
  const list = normalizeDeposits(disk[DEPOSIT_INDEX_KEY]);
  const idx = list.findIndex(item => item.id === record.id);
  if (idx >= 0) {
    list[idx] = record;
  } else {
    list.unshift(record);
  }
  disk[DEPOSIT_INDEX_KEY] = list;
  disk[`zenivora:deposit:${record.id}`] = record;
  if (record.txid) {
    disk[`zenivora:deposit:tx:${record.txid.toLowerCase()}`] = record.id;
  }
  writeDiskStore(disk);
}

function unlockMatureDepositsForUser(state, now = Date.now()) {
  if (!state || !Array.isArray(state.deposits) || state.deposits.length === 0) {
    return false;
  }
  const disk = loadDiskStore();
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
      if (depositUnlockLocks.has(dep.id)) continue;
      depositUnlockLocks.add(dep.id);
      try {
        const unlockAmount = roundUsd(dep.verifiedAmount ?? dep.amount);
        if (!(unlockAmount > 0)) continue;

        const unlockGuardKey = `zenivora:deposit:unlocked:${dep.id}`;
        if (disk[unlockGuardKey]) continue;

        const updatedDep = {
          ...dep,
          status: 'Completed',
          unlocked: true,
          unlockedAt: now,
          updatedAt: now
        };
        state.deposits[i] = updatedDep;
        state.lockedBalance = roundUsd(Math.max(0, (state.lockedBalance || 0) - unlockAmount));
        state.balance = roundUsd((state.balance || 0) + unlockAmount);

        const freshDisk = loadDiskStore();
        freshDisk[unlockGuardKey] = { depositId: dep.id, userId: state.userId, amount: unlockAmount, unlockedAt: now };
        writeDiskStore(freshDisk);
        upsertGlobalDeposit(updatedDep);
        changed = true;
      } finally {
        depositUnlockLocks.delete(dep.id);
      }
    }
  }

  if (changed) {
    saveUserState(state.userId, state);
  }
  return changed;
}

function processAllMatureDeposits(now = Date.now()) {
  const all = getGlobalDeposits();
  const mature = all.filter(d => d.status === 'Locked (120h)' && d.credited && !d.unlocked && d.unlockAt && now >= d.unlockAt);
  const seenUsers = new Set();
  let unlockedCount = 0;
  for (const dep of mature) {
    if (!dep.userId || seenUsers.has(dep.userId)) continue;
    seenUsers.add(dep.userId);
    try {
      const state = getUserState(dep.userId);
      if (unlockMatureDepositsForUser(state, now)) {
        unlockedCount += 1;
      }
    } catch (e) {}
  }
  return unlockedCount;
}

function buildPublicAppConfigPayload() {
  const cfg = getAppConfig();
  const tasks = getTasksConfig().filter(t => t.enabled);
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

// =====================================================
// PUBLIC APP CONFIG & TASK CONFIG ROUTES
// =====================================================
app.get('/api/app/config', (req, res) => {
  try {
    res.json(buildPublicAppConfigPayload());
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'CONFIG_ERROR', message: 'Failed to load app config.' });
  }
});

// Task Status Route
app.get('/api/tasks/status', (req, res) => {
  try {
    const userId = req.query.userId || 'anonymous';
    const state = getUserState(userId);
    syncUserProfileFromHeaders(req, state);
    unlockMatureDepositsForUser(state);
    const freeMining = getFreeMiningTiming(state);
    const appPayload = buildPublicAppConfigPayload();
    res.json({
      ok: true,
      success: true,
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
      totalReferrals: state.totalReferrals || 0,
      miningPower: state.miningPower || 0.00,
      wallet: state.wallet || null,
      createdAt: state.createdAt || null,
      claimedTasks: state.claimedTasks || [],
      redeemedGiftCodes: state.redeemedGiftCodes || [],
      appConfig: appPayload,
      ...freeMining
    });
  } catch (err) {
    if (err.message && err.message.startsWith('INVALID_USER_ID')) {
      return res.status(400).json({ ok: false, error: 'INVALID_USER_ID', message: err.message });
    }
    res.status(500).json({ ok: false, error: 'Internal server error' });
  }
});

// Free Mining Status Route
app.get('/api/mining/free/status', (req, res) => {
  try {
    const userId = req.query.userId || 'anonymous';
    const state = getUserState(userId);
    unlockMatureDepositsForUser(state);
    const cfg = getAppConfig();
    const freeMining = getFreeMiningTiming(state);
    res.json({
      ok: true,
      success: true,
      userId: state.userId,
      balance: state.balance,
      lockedBalance: state.lockedBalance || 0.00,
      lockedDeposits: getActiveLockedDeposits(state.deposits),
      serverTime: Date.now(),
      totalEarned: state.totalEarned,
      miningEnabled: Boolean(cfg.miningEnabled && !state.miningDisabled),
      freeMiningReward: cfg.freeMiningReward,
      ...freeMining
    });
  } catch (err) {
    if (err.message && err.message.startsWith('INVALID_USER_ID')) {
      return res.status(400).json({ ok: false, success: false, error: 'INVALID_USER_ID', message: err.message });
    }
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to load free mining status.' });
  }
});

// Free Mining Claim Route (24-hour backend cooldown + duplicate/concurrency protection)
app.post('/api/mining/free/claim', (req, res) => {
  const cfg = getAppConfig();
  if (cfg.maintenanceMode) {
    return res.status(503).json({
      ok: false,
      success: false,
      claimed: false,
      error: 'MAINTENANCE_MODE',
      message: cfg.maintenanceMessage
    });
  }

  const { userId } = req.body || {};
  const cleanId = cleanUserIdStr(userId);
  if (!cleanId || cleanId === 'anonymous' || cleanId === 'undefined' || cleanId === 'null') {
    return res.status(400).json({
      ok: false,
      success: false,
      claimed: false,
      error: 'INVALID_USER_ID',
      message: 'Valid Telegram user ID is required to claim free mining.'
    });
  }

  if (freeMiningClaimLocks.has(cleanId)) {
    return res.status(429).json({
      ok: false,
      success: false,
      claimed: false,
      error: 'CLAIM_IN_PROGRESS',
      message: 'Claim request already in progress. Please wait.'
    });
  }

  freeMiningClaimLocks.add(cleanId);
  try {
    const state = getUserState(cleanId);
    if (state.status === 'suspended') {
      return res.status(403).json({
        ok: false,
        success: false,
        claimed: false,
        error: 'USER_SUSPENDED',
        message: 'Your account is suspended. Please contact support.'
      });
    }
    if (!cfg.miningEnabled || state.miningDisabled) {
      return res.status(403).json({
        ok: false,
        success: false,
        claimed: false,
        error: 'MINING_DISABLED',
        message: 'Mining is currently paused.'
      });
    }

    const now = Date.now();
    unlockMatureDepositsForUser(state, now);
    const timingCheck = getFreeMiningTiming(state, now);
    if (timingCheck.nextFreeMiningClaimAt && now < timingCheck.nextFreeMiningClaimAt) {
      return res.status(429).json({
        ok: false,
        success: false,
        claimed: false,
        error: 'COOLDOWN_ACTIVE',
        message: 'Your free mining reward is still on cooldown.',
        balance: state.balance,
        totalEarned: state.totalEarned,
        ...timingCheck
      });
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

    saveUserState(cleanId, state);

    const timing = getFreeMiningTiming(state, now);
    res.json({
      ok: true,
      success: true,
      claimed: true,
      reward,
      newBalance: state.balance,
      balance: state.balance,
      lockedBalance: state.lockedBalance || 0.00,
      lockedDeposits: getActiveLockedDeposits(state.deposits),
      serverTime: now,
      totalEarned: state.totalEarned,
      ...timing
    });
  } catch (err) {
    console.error('[Free Mining Claim Error]:', err);
    res.status(500).json({
      ok: false,
      success: false,
      claimed: false,
      error: 'SERVER_ERROR',
      message: 'Failed to claim free mining reward. Please try again.'
    });
  } finally {
    freeMiningClaimLocks.delete(cleanId);
  }
});

// Wallet Address Routes
app.get('/api/user/wallet', (req, res) => {
  try {
    const userId = req.query.userId || 'anonymous';
    const state = getUserState(userId);
    res.json({
      ok: true,
      wallet: state.wallet || null,
      balance: state.balance,
      totalEarned: state.totalEarned,
      createdAt: state.createdAt || null
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: 'Internal server error' });
  }
});

app.post('/api/user/wallet', (req, res) => {
  try {
    const { userId, wallet } = req.body || {};
    if (!wallet || typeof wallet !== 'string') {
      return res.status(400).json({ ok: false, error: 'Wallet address is required' });
    }
    const trimmed = wallet.trim();
    if (!/^0x[a-fA-F0-9]{40}$/.test(trimmed)) {
      return res.status(400).json({
        ok: false,
        error: 'Invalid BEP20 address. Must start with 0x and contain exactly 40 hexadecimal characters (42 total).'
      });
    }
    const state = getUserState(userId);
    if (state.status === 'suspended') {
      return res.status(403).json({ ok: false, error: 'Account suspended.' });
    }
    state.wallet = trimmed;
    saveUserState(userId, state);
    res.json({
      ok: true,
      wallet: state.wallet,
      balance: state.balance,
      totalEarned: state.totalEarned,
      createdAt: state.createdAt || null
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: 'Failed to save wallet address' });
  }
});

// Gift Code Redemption Route
app.post('/api/gifts/redeem', (req, res) => {
  const cfg = getAppConfig();
  if (cfg.maintenanceMode) {
    return res.status(503).json({
      ok: false,
      success: false,
      error: 'MAINTENANCE_MODE',
      message: cfg.maintenanceMessage
    });
  }

  try {
    const { userId, code: rawCode } = req.body || {};
    const cleanId = cleanUserIdStr(userId);
    if (!cleanId || cleanId === 'anonymous' || cleanId === 'undefined' || cleanId === 'null') {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'INVALID_USER_ID',
        message: 'Valid Telegram user ID is required.'
      });
    }

    const code = String(rawCode || '').trim().toUpperCase();
    if (!code || code.length < 3 || code.length > 40) {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'INVALID_CODE',
        message: 'Please enter a valid gift code.'
      });
    }

    const state = getUserState(cleanId);
    if (state.status === 'suspended') {
      return res.status(403).json({
        ok: false,
        success: false,
        error: 'USER_SUSPENDED',
        message: 'Your account is suspended.'
      });
    }

    const gifts = getGiftsConfig();
    const giftIdx = gifts.findIndex(g => g.code === code);
    if (giftIdx < 0) {
      return res.status(404).json({
        ok: false,
        success: false,
        error: 'GIFT_NOT_FOUND',
        message: 'Gift code not found.'
      });
    }

    const gift = gifts[giftIdx];
    if (!gift.enabled) {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'GIFT_DISABLED',
        message: 'This gift code is no longer active.'
      });
    }

    const now = Date.now();
    if (gift.expiresAt && now > gift.expiresAt) {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'GIFT_EXPIRED',
        message: 'This gift code has expired.'
      });
    }

    if (gift.usedCount >= gift.maxUses) {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'GIFT_LIMIT_REACHED',
        message: 'This gift code has reached its maximum redemptions.'
      });
    }

    const alreadyRedeemed =
      (Array.isArray(state.redeemedGiftCodes) && state.redeemedGiftCodes.includes(code)) ||
      (Array.isArray(gift.redeemedBy) && gift.redeemedBy.some(r => String(r.userId) === cleanId));

    if (alreadyRedeemed) {
      return res.status(409).json({
        ok: false,
        success: false,
        error: 'ALREADY_REDEEMED',
        message: 'You have already redeemed this gift code.'
      });
    }

    const reward = roundUsd(gift.reward);
    state.balance = roundUsd(state.balance + reward);
    state.totalEarned = roundUsd((state.totalEarned || 0) + reward);
    if (!Array.isArray(state.redeemedGiftCodes)) state.redeemedGiftCodes = [];
    state.redeemedGiftCodes.push(code);
    if (!Array.isArray(state.rewardHistory)) state.rewardHistory = [];
    state.rewardHistory.push({
      type: 'gift_code',
      taskId: `gift:${code}`,
      code,
      amount: reward,
      claimedAt: now
    });

    gift.usedCount = gift.usedCount + 1;
    gift.redeemedBy.unshift({
      userId: cleanId,
      username: state.username || null,
      amount: reward,
      redeemedAt: now
    });
    gift.updatedAt = now;
    gifts[giftIdx] = gift;

    saveUserState(cleanId, state);
    saveGiftsConfig(gifts);

    res.json({
      ok: true,
      success: true,
      code,
      reward,
      newBalance: state.balance,
      totalEarned: state.totalEarned,
      message: `Gift code redeemed! +$${reward.toFixed(2)} USDT added to your Main Balance.`
    });
  } catch (err) {
    console.error('[Gift Redeem Error]:', err);
    res.status(500).json({
      ok: false,
      success: false,
      error: 'SERVER_ERROR',
      message: 'Failed to redeem gift code.'
    });
  }
});

// Withdrawal Routes
app.get('/api/withdrawals', (req, res) => {
  try {
    const userId = req.query.userId;
    const cleanId = cleanUserIdStr(userId);
    if (!cleanId || cleanId === 'anonymous' || cleanId === 'undefined' || cleanId === 'null') {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'INVALID_USER_ID',
        message: 'Valid Telegram user ID is required.'
      });
    }
    const state = getUserState(cleanId);
    unlockMatureDepositsForUser(state);
    const { minWithdrawal, withdrawalFee } = getWithdrawalConfig();
    res.json({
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
      minWithdrawal,
      withdrawalFee,
      withdrawals: normalizeWithdrawals(state.withdrawals)
    });
  } catch (err) {
    res.status(500).json({
      ok: false,
      success: false,
      error: 'STORAGE_ERROR',
      message: 'Failed to load withdrawal data.'
    });
  }
});

app.post('/api/withdrawals/request', async (req, res) => {
  const cfg = getAppConfig();
  if (cfg.maintenanceMode) {
    return res.status(503).json({
      ok: false,
      success: false,
      error: 'MAINTENANCE_MODE',
      message: cfg.maintenanceMessage
    });
  }

  const { userId, amount: rawAmount, wallet: rawWallet, requestId } = req.body || {};
  const cleanId = cleanUserIdStr(userId);
  if (!cleanId || cleanId === 'anonymous' || cleanId === 'undefined' || cleanId === 'null') {
    return res.status(400).json({
      ok: false,
      success: false,
      error: 'INVALID_USER_ID',
      message: 'Valid Telegram user ID is required.'
    });
  }

  if (withdrawalRequestLocks.has(cleanId)) {
    return res.status(429).json({
      ok: false,
      success: false,
      error: 'WITHDRAWAL_IN_PROGRESS',
      message: 'Another withdrawal request is currently processing. Please wait.'
    });
  }

  withdrawalRequestLocks.add(cleanId);
  try {
    const state = getUserState(cleanId);
    if (state.status === 'suspended') {
      return res.status(403).json({
        ok: false,
        success: false,
        error: 'USER_SUSPENDED',
        message: 'Your account is suspended. Withdrawals are disabled.'
      });
    }
    syncUserProfileFromHeaders(req, state);
    unlockMatureDepositsForUser(state);
    const { minWithdrawal, withdrawalFee } = getWithdrawalConfig(cfg);
    const cleanRequestId = requestId ? String(requestId).trim().slice(0, 80) : null;

    if (cleanRequestId) {
      const existingByReq = state.withdrawals.find(w => w.requestId && w.requestId === cleanRequestId);
      if (existingByReq) {
        return res.status(200).json({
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
        });
      }
    }

    const trimmedWallet = typeof rawWallet === 'string' ? rawWallet.trim() : '';
    if (!/^0x[a-fA-F0-9]{40}$/.test(trimmedWallet)) {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'INVALID_WALLET',
        message: 'Invalid BEP20 wallet address. Must start with 0x and be 42 characters long.'
      });
    }

    const parsedAmount = Number(rawAmount);
    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'INVALID_AMOUNT',
        message: 'Please enter a valid withdrawal amount.'
      });
    }

    const amount = roundUsd(parsedAmount);
    if (Math.abs(parsedAmount - amount) > 0.0001) {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'INVALID_AMOUNT_PRECISION',
        message: 'Withdrawal amount can have at most 2 decimal places.'
      });
    }

    if (amount < minWithdrawal) {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'BELOW_MINIMUM',
        message: `Minimum withdrawal amount is $${minWithdrawal.toFixed(2)} USDT.`
      });
    }

    if (amount <= withdrawalFee) {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'AMOUNT_TOO_LOW',
        message: `Withdrawal amount must exceed the $${withdrawalFee.toFixed(2)} USDT fee.`
      });
    }

    if (amount > state.balance) {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'INSUFFICIENT_BALANCE',
        message: `Insufficient available balance. Available: $${state.balance.toFixed(2)} USDT.`
      });
    }

    const now = Date.now();
    const rapidDup = state.withdrawals.find(w =>
      w.status === 'Pending' &&
      w.amount === amount &&
      w.wallet.toLowerCase() === trimmedWallet.toLowerCase() &&
      (now - w.createdAt) < 10000
    );
    if (rapidDup) {
      return res.status(409).json({
        ok: false,
        success: false,
        error: 'DUPLICATE_WITHDRAWAL',
        message: 'A matching pending withdrawal was just submitted. Please wait before retrying.',
        withdrawal: rapidDup
      });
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
    if (!state.wallet) {
      state.wallet = trimmedWallet;
    }
    state.withdrawals = [withdrawal, ...normalizeWithdrawals(state.withdrawals)];

    saveUserState(cleanId, state);
    upsertGlobalWithdrawal(withdrawal);

    res.status(201).json({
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
    });
  } catch (err) {
    console.error('[Withdrawal Request Error]:', err);
    res.status(500).json({
      ok: false,
      success: false,
      error: 'STORAGE_ERROR',
      message: 'Failed to process withdrawal request. Please try again.'
    });
  } finally {
    withdrawalRequestLocks.delete(cleanId);
  }
});

// Deposit Routes (BEP20 USDT)
app.get('/api/deposits', (req, res) => {
  try {
    const userId = req.query.userId;
    const cleanId = cleanUserIdStr(userId);
    if (!cleanId || cleanId === 'anonymous' || cleanId === 'undefined' || cleanId === 'null') {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'INVALID_USER_ID',
        message: 'Valid Telegram user ID is required.'
      });
    }

    const cfg = getAppConfig();
    const state = getUserState(cleanId);
    unlockMatureDepositsForUser(state);
    const now = Date.now();

    res.json({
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
      serverTime: now,
      deposits: normalizeDeposits(state.deposits, cfg.depositAddress)
    });
  } catch (err) {
    res.status(500).json({
      ok: false,
      success: false,
      error: 'STORAGE_ERROR',
      message: 'Failed to load deposit data.'
    });
  }
});

app.post('/api/deposits/request', async (req, res) => {
  const cfg = getAppConfig();
  if (cfg.maintenanceMode) {
    return res.status(503).json({
      ok: false,
      success: false,
      error: 'MAINTENANCE_MODE',
      message: cfg.maintenanceMessage
    });
  }

  const { userId, amount: rawAmount, txid: rawTxid } = req.body || {};
  const cleanId = cleanUserIdStr(userId);
  if (!cleanId || cleanId === 'anonymous' || cleanId === 'undefined' || cleanId === 'null') {
    return res.status(400).json({
      ok: false,
      success: false,
      error: 'INVALID_USER_ID',
      message: 'Valid Telegram user ID is required.'
    });
  }

  const trimmedTxid = typeof rawTxid === 'string' ? rawTxid.trim().toLowerCase() : '';
  if (!/^0x[a-f0-9]{64}$/.test(trimmedTxid)) {
    return res.status(400).json({
      ok: false,
      success: false,
      error: 'INVALID_TXID',
      message: 'Invalid TXID. Must be a 66-character BNB Smart Chain transaction hash starting with 0x.'
    });
  }

  const parsedAmount = Number(rawAmount);
  if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
    return res.status(400).json({
      ok: false,
      success: false,
      error: 'INVALID_AMOUNT',
      message: 'Please enter a valid USDT deposit amount.'
    });
  }

  const amount = roundUsd(parsedAmount);
  if (Math.abs(parsedAmount - amount) > 0.0001) {
    return res.status(400).json({
      ok: false,
      success: false,
      error: 'INVALID_AMOUNT_PRECISION',
      message: 'Deposit amount can have at most 2 decimal places.'
    });
  }

  const minDeposit = cfg.minDeposit || MIN_DEPOSIT_AMOUNT;
  if (amount < minDeposit) {
    return res.status(400).json({
      ok: false,
      success: false,
      error: 'BELOW_MINIMUM_DEPOSIT',
      message: `Minimum deposit amount is $${minDeposit.toFixed(2)} USDT.`
    });
  }

  if (depositTxLocks.has(trimmedTxid)) {
    return res.status(429).json({
      ok: false,
      success: false,
      error: 'DEPOSIT_IN_PROGRESS',
      message: 'This transaction is already being processed. Please wait.'
    });
  }

  depositTxLocks.add(trimmedTxid);
  try {
    const state = getUserState(cleanId);
    if (state.status === 'suspended') {
      return res.status(403).json({
        ok: false,
        success: false,
        error: 'USER_SUSPENDED',
        message: 'Your account is suspended. Deposits are disabled.'
      });
    }
    syncUserProfileFromHeaders(req, state);

    const disk = loadDiskStore();
    const existingTxId = disk[`zenivora:deposit:tx:${trimmedTxid}`];
    const allDeposits = getGlobalDeposits();
    const existingGlobal = existingTxId
      ? allDeposits.find(d => d.id === existingTxId)
      : allDeposits.find(d => d.txid === trimmedTxid);
    if (existingGlobal) {
      return res.status(409).json({
        ok: false,
        success: false,
        error: 'DUPLICATE_TXID',
        message: 'This TXID has already been submitted.',
        deposit: existingGlobal
      });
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
    saveUserState(cleanId, state);
    upsertGlobalDeposit(deposit);

    res.status(201).json({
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
    });
  } catch (err) {
    console.error('[Deposit Request Error]:', err);
    res.status(500).json({
      ok: false,
      success: false,
      error: 'STORAGE_ERROR',
      message: 'Failed to submit deposit request. Please try again.'
    });
  } finally {
    depositTxLocks.delete(trimmedTxid);
  }
});

// Task Verify Route (supports dynamic admin tasks)
function resolveTaskDefinition(rawKey) {
  const key = String(rawKey || '').trim();
  const aliasMap = { '1': 'task_channel', '2': 'task_group' };
  const resolvedId = aliasMap[key] || key || 'task_channel';
  const tasks = getTasksConfig();
  return tasks.find(t => t.id === resolvedId) || null;
}

app.post('/api/tasks/verify', async (req, res) => {
  const cfg = getAppConfig();
  if (cfg.maintenanceMode) {
    return res.status(503).json({
      ok: false,
      success: false,
      verified: false,
      error: 'MAINTENANCE_MODE',
      message: cfg.maintenanceMessage
    });
  }

  try {
    const { taskId, task_id, userId } = req.body || {};
    const taskDef = resolveTaskDefinition(taskId || (task_id ? String(task_id) : 'task_channel'));
    if (!taskDef || !taskDef.enabled) {
      return res.status(400).json({
        ok: false,
        success: false,
        verified: false,
        error: 'INVALID_TASK',
        message: 'Task not found or currently disabled.'
      });
    }

    const state = getUserState(userId);
    if (state.status === 'suspended') {
      return res.status(403).json({
        ok: false,
        success: false,
        verified: false,
        error: 'USER_SUSPENDED',
        message: 'Your account is suspended.'
      });
    }

    const targetKey = taskDef.id;
    if (!state.tasks[targetKey]) {
      state.tasks[targetKey] = { verified: false, claimed: false };
    }

    if (state.tasks[targetKey].verified || state.tasks[targetKey].claimed) {
      return res.json({
        ok: true,
        success: true,
        verified: true,
        joined: true,
        claimed: state.tasks[targetKey].claimed
      });
    }

    if (taskDef.verificationType === 'link_visit' || taskDef.verificationType === 'manual') {
      state.tasks[targetKey].verified = true;
      saveUserState(userId, state);
      return res.json({
        ok: true,
        success: true,
        verified: true,
        joined: true,
        claimed: Boolean(state.tasks[targetKey].claimed)
      });
    }

    const channel = taskDef.chatTarget || extractChatTargetFromUrl(taskDef.url);
    const result = await verifyTelegramMembership(channel, userId);

    if (result.status === 'SUCCESS' && result.joined) {
      state.tasks[targetKey].verified = true;
      saveUserState(userId, state);
      return res.json({
        ok: true,
        success: true,
        verified: true,
        joined: true,
        claimed: Boolean(state.tasks[targetKey].claimed)
      });
    }

    if (result.status === 'NOT_JOINED') {
      state.tasks[targetKey].verified = false;
      return res.status(403).json({
        ok: false,
        success: false,
        verified: false,
        joined: false,
        error: 'NOT_JOINED',
        message: result.message || 'Please join the Telegram channel first.'
      });
    }

    if (result.status === 'CONFIG_ERROR') {
      return res.status(503).json({
        ok: false,
        success: false,
        verified: false,
        status: 'CONFIG_ERROR',
        error: 'CONFIG_ERROR',
        message: result.message
      });
    }

    if (result.status === 'INVALID_USER') {
      return res.status(400).json({
        ok: false,
        success: false,
        verified: false,
        status: 'INVALID_USER',
        error: 'INVALID_USER',
        message: result.message || 'Valid Telegram numeric user ID is required for verification.'
      });
    }

    return res.status(502).json({
      ok: false,
      success: false,
      verified: false,
      status: result.status || 'TELEGRAM_ERROR',
      error: result.error || 'TELEGRAM_ERROR',
      message: result.message || 'Telegram verification failed',
      details: result.details || 'Unable to verify membership at this time.'
    });
  } catch (err) {
    console.error('[Verify Route Error]:', err);
    res.status(500).json({
      ok: false,
      success: false,
      verified: false,
      error: 'SERVER_ERROR',
      message: 'Verification server is temporarily unavailable. Please try again.'
    });
  }
});

// Task Claim Route
app.post('/api/tasks/claim', (req, res) => {
  const cfg = getAppConfig();
  if (cfg.maintenanceMode) {
    return res.status(503).json({
      ok: false,
      success: false,
      claimed: false,
      error: 'MAINTENANCE_MODE',
      message: cfg.maintenanceMessage
    });
  }

  try {
    const { taskId, task_id, userId } = req.body || {};
    const taskDef = resolveTaskDefinition(taskId || (task_id ? String(task_id) : 'task_channel'));
    if (!taskDef || !taskDef.enabled) {
      return res.status(400).json({
        ok: false,
        success: false,
        claimed: false,
        error: 'INVALID_TASK',
        message: 'Task not found or disabled.'
      });
    }

    const targetKey = taskDef.id;
    const state = getUserState(userId);
    if (state.status === 'suspended') {
      return res.status(403).json({
        ok: false,
        success: false,
        claimed: false,
        error: 'USER_SUSPENDED',
        message: 'Your account is suspended.'
      });
    }

    if (!state.tasks[targetKey]) {
      state.tasks[targetKey] = { verified: false, claimed: false };
    }

    if (!state.tasks[targetKey].verified && !state.tasks[targetKey].claimed) {
      return res.status(400).json({
        ok: false,
        success: false,
        claimed: false,
        error: 'NOT_VERIFIED',
        message: 'Please verify task completion before claiming reward.'
      });
    }

    if (state.tasks[targetKey].claimed || (Array.isArray(state.claimedTasks) && state.claimedTasks.includes(targetKey))) {
      return res.json({
        ok: true,
        success: true,
        claimed: true,
        alreadyClaimed: true,
        newBalance: state.balance,
        totalEarned: state.totalEarned,
        tasks: state.tasks,
        claimedTasks: state.claimedTasks
      });
    }

    const reward = roundUsd(taskDef.reward >= 0 ? taskDef.reward : 0.01);
    state.tasks[targetKey].claimed = true;
    state.tasks[targetKey].verified = true;
    if (!Array.isArray(state.claimedTasks)) state.claimedTasks = [];
    if (!state.claimedTasks.includes(targetKey)) {
      state.claimedTasks.push(targetKey);
    }
    state.balance = roundUsd(state.balance + reward);
    state.totalEarned = roundUsd((state.totalEarned || 0) + reward);
    if (!Array.isArray(state.rewardHistory)) state.rewardHistory = [];
    state.rewardHistory.push({
      type: 'task',
      taskId: targetKey,
      amount: reward,
      claimedAt: Date.now()
    });

    saveUserState(userId, state);

    res.json({
      ok: true,
      success: true,
      claimed: true,
      reward,
      newBalance: state.balance,
      totalEarned: state.totalEarned,
      tasks: state.tasks,
      claimedTasks: state.claimedTasks
    });
  } catch (err) {
    console.error('[Claim Route Error]:', err);
    res.status(500).json({
      ok: false,
      success: false,
      claimed: false,
      error: 'SERVER_ERROR',
      message: 'Failed to claim task reward. Please try again.'
    });
  }
});

// =====================================================
// ADMIN API ROUTES (All protected by verifyAdminRequest)
// =====================================================

function sendAuthFail(res, auth) {
  return res.status(auth.status).json({
    ok: false,
    success: false,
    error: auth.error,
    message: auth.message
  });
}

// 1. Admin Session Check
app.get('/api/admin/session', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) {
    if (auth.error === 'FORBIDDEN_ADMIN') {
      return sendAuthFail(res, auth);
    }
    const configuredSecret = Boolean((process.env.ADMIN_SECRET || '').trim());
    const botTokenConfigured = Boolean((process.env.TELEGRAM_BOT_TOKEN || process.env.BOT_TOKEN || '').trim());
    const rawAdminIdsEnv = String(process.env.ADMIN_TELEGRAM_IDS ?? process.env.ADMIN_TELEGRAM_ID ?? '').trim();
    const parsedAdminIds = getConfiguredAdminIds();
    const telegramAdminConfigured = parsedAdminIds.length > 0;
    return res.status(auth.status).json({
      ok: false,
      success: false,
      authorized: false,
      error: auth.error,
      message: auth.message,
      telegramCheckReason: auth.telegramCheckReason || null,
      telegramInitProvided: Boolean(req.headers['x-telegram-init-data']),
      secretAuthAvailable: configuredSecret,
      telegramAuthAvailable: Boolean(botTokenConfigured && telegramAdminConfigured),
      adminIdsConfigured: telegramAdminConfigured,
      diagnostics: {
        hasAdminSecret: configuredSecret,
        hasTelegramBotToken: botTokenConfigured,
        hasNotificationChatId: Boolean(resolveNotificationChatId()),
        hasAdminTelegramIds: Boolean(rawAdminIdsEnv),
        adminIdsCount: parsedAdminIds.length,
        telegramAuthAvailable: Boolean(botTokenConfigured && telegramAdminConfigured),
        serverVersion: '2026-12-08-admin-v2'
      }
    });
  }
  res.json({
    ok: true,
    success: true,
    authorized: true,
    adminId: auth.adminId,
    username: auth.username || null,
    authMethod: auth.authMethod,
    diagnostics: {
      hasAdminSecret: Boolean((process.env.ADMIN_SECRET || '').trim()),
      hasTelegramBotToken: Boolean((process.env.TELEGRAM_BOT_TOKEN || process.env.BOT_TOKEN || '').trim()),
      hasNotificationChatId: Boolean(resolveNotificationChatId()),
      hasAdminTelegramIds: Boolean(String(process.env.ADMIN_TELEGRAM_IDS ?? process.env.ADMIN_TELEGRAM_ID ?? '').trim()),
      adminIdsCount: getConfiguredAdminIds().length,
      telegramAuthAvailable: true,
      serverVersion: '2026-12-08-admin-v2'
    }
  });
});

// 2. Admin Dashboard Live Overview
app.get('/api/admin/dashboard', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    processAllMatureDeposits();
    const users = listAllUsersFromDisk();
    const deposits = getGlobalDeposits();
    const withdrawals = getGlobalWithdrawals();
    const auditLogs = getAuditLogs();

    const activeUsers = users.filter(u => u.status !== 'suspended').length;
    const suspendedUsers = users.filter(u => u.status === 'suspended').length;

    const pendingDeposits = deposits.filter(d => d.status === 'Pending Review');
    const approvedDeposits = deposits.filter(d => d.status === 'Locked (120h)' || d.status === 'Completed');
    const pendingWithdrawals = withdrawals.filter(w => w.status === 'Pending' || w.status === 'Approved');
    const completedWithdrawals = withdrawals.filter(w => w.status === 'Paid');

    const totalMainBalance = roundUsd(users.reduce((s, u) => s + (Number(u.balance) || 0), 0));
    const totalLockedBalance = roundUsd(users.reduce((s, u) => s + (Number(u.lockedBalance) || 0), 0));
    const totalReservedBalance = roundUsd(users.reduce((s, u) => s + (Number(u.reservedBalance) || 0), 0));
    const totalMiningEarnings = roundUsd(users.reduce((s, u) => s + (Number(u.miningEarnings) || 0), 0));
    const totalReferralEarnings = roundUsd(users.reduce((s, u) => s + (Number(u.referralEarnings) || 0), 0));

    res.json({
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
        totalMainBalance,
        totalLockedBalance,
        totalReservedBalance,
        totalMiningEarnings,
        totalReferralEarnings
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
    });
  } catch (err) {
    console.error('[Admin Dashboard Error]:', err);
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to load admin dashboard.' });
  }
});

// 3. User Management Routes
app.get('/api/admin/users', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    processAllMatureDeposits();
    const search = String(req.query.search || '').trim().toLowerCase();
    const statusFilter = String(req.query.status || '').trim().toLowerCase();
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(5, parseInt(req.query.limit, 10) || 20));

    let users = listAllUsersFromDisk();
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

    res.json({
      ok: true,
      success: true,
      total,
      page: safePage,
      limit,
      totalPages,
      users: paged
    });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to load users.' });
  }
});

app.get('/api/admin/users/:userId', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const cleanId = cleanUserIdStr(req.params.userId);
    const disk = loadDiskStore();
    if (!disk[getCanonicalUserKey(cleanId)] && !disk[cleanId]) {
      return res.status(404).json({ ok: false, success: false, error: 'USER_NOT_FOUND', message: 'User not found.' });
    }
    const state = getUserState(cleanId);
    unlockMatureDepositsForUser(state);
    res.json({
      ok: true,
      success: true,
      user: state
    });
  } catch (err) {
    res.status(400).json({ ok: false, success: false, error: 'INVALID_USER_ID', message: err.message });
  }
});

app.post('/api/admin/users/status', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const { userId, status, miningDisabled, reason } = req.body || {};
    const cleanId = cleanUserIdStr(userId);
    if (!cleanId) {
      return res.status(400).json({ ok: false, success: false, error: 'INVALID_USER_ID', message: 'userId is required.' });
    }
    const state = getUserState(cleanId);
    const previous = { status: state.status, miningDisabled: state.miningDisabled };

    if (status !== undefined) {
      if (status !== 'active' && status !== 'suspended') {
        return res.status(400).json({ ok: false, success: false, error: 'INVALID_STATUS', message: 'Status must be active or suspended.' });
      }
      state.status = status;
    }
    if (miningDisabled !== undefined) {
      state.miningDisabled = Boolean(miningDisabled);
    }

    saveUserState(cleanId, state);
    appendAuditLog({
      adminId: auth.adminId,
      authMethod: auth.authMethod,
      action: status !== undefined ? 'USER_STATUS_UPDATE' : 'USER_MINING_TOGGLE',
      target: `user:${cleanId}`,
      previousValue: previous,
      newValue: { status: state.status, miningDisabled: state.miningDisabled },
      reason: reason || (status === 'suspended' ? 'Suspended by admin' : 'Updated by admin')
    });

    res.json({ ok: true, success: true, user: state });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to update user status.' });
  }
});

app.post('/api/admin/users/balance', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const { userId, balanceType, operation, amount: rawAmount, reason, idempotencyKey } = req.body || {};
    const cleanId = cleanUserIdStr(userId);
    if (!cleanId) {
      return res.status(400).json({ ok: false, success: false, error: 'INVALID_USER_ID', message: 'userId is required.' });
    }
    if (balanceType !== 'main' && balanceType !== 'locked') {
      return res.status(400).json({ ok: false, success: false, error: 'INVALID_BALANCE_TYPE', message: 'balanceType must be main or locked.' });
    }
    if (operation !== 'credit' && operation !== 'debit') {
      return res.status(400).json({ ok: false, success: false, error: 'INVALID_OPERATION', message: 'operation must be credit or debit.' });
    }
    const cleanReason = String(reason || '').trim();
    if (cleanReason.length < 3) {
      return res.status(400).json({ ok: false, success: false, error: 'REASON_REQUIRED', message: 'A clear adjustment reason (min 3 characters) is required.' });
    }

    const parsedAmount = Number(rawAmount);
    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      return res.status(400).json({ ok: false, success: false, error: 'INVALID_AMOUNT', message: 'Amount must be a positive number.' });
    }
    const amount = roundUsd(parsedAmount);
    if (Math.abs(parsedAmount - amount) > 0.0001 || amount <= 0) {
      return res.status(400).json({ ok: false, success: false, error: 'INVALID_AMOUNT_PRECISION', message: 'Amount can have at most 2 decimal places.' });
    }

    const cleanIdem = idempotencyKey ? String(idempotencyKey).trim().slice(0, 80) : '';
    const disk = loadDiskStore();
    if (cleanIdem && disk[`zenivora:admin:adj:${cleanIdem}`]) {
      const existing = disk[`zenivora:admin:adj:${cleanIdem}`];
      const currentState = getUserState(cleanId);
      return res.json({
        ok: true,
        success: true,
        duplicate: true,
        adjustment: existing,
        user: currentState
      });
    }

    const state = getUserState(cleanId);
    const field = balanceType === 'locked' ? 'lockedBalance' : 'balance';
    const previousBalance = roundUsd(state[field] || 0);
    const delta = operation === 'credit' ? amount : -amount;
    const newBalance = roundUsd(previousBalance + delta);

    if (newBalance < 0) {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'NEGATIVE_BALANCE_FORBIDDEN',
        message: `Cannot deduct $${amount.toFixed(2)}: user only has $${previousBalance.toFixed(2)} in ${balanceType === 'locked' ? 'Locked Balance' : 'Main Balance'}.`
      });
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

    saveUserState(cleanId, state);
    if (cleanIdem) {
      const freshDisk = loadDiskStore();
      freshDisk[`zenivora:admin:adj:${cleanIdem}`] = adjRecord;
      writeDiskStore(freshDisk);
    }

    appendAuditLog({
      adminId: auth.adminId,
      authMethod: auth.authMethod,
      action: balanceType === 'locked' ? 'ADMIN_LOCKED_BALANCE_ADJUST' : 'ADMIN_MAIN_BALANCE_ADJUST',
      target: `user:${cleanId}`,
      previousValue: { [field]: previousBalance },
      newValue: { [field]: newBalance, operation, amount },
      reason: cleanReason
    });

    sendTelegramNotification({
      eventTitle: `Admin Balance Adjustment (${balanceType === 'locked' ? 'Locked' : 'Main'})`,
      userId: cleanId,
      amount,
      status: `${operation.toUpperCase()} ($${previousBalance.toFixed(2)} → $${newBalance.toFixed(2)})`,
      note: cleanReason,
      category: 'admin'
    }).catch(() => {});

    res.json({
      ok: true,
      success: true,
      adjustment: adjRecord,
      user: state
    });
  } catch (err) {
    console.error('[Admin Balance Adjust Error]:', err);
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to adjust balance.' });
  }
});

// 4. Admin Deposit Review Routes
app.get('/api/admin/deposits', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    processAllMatureDeposits();
    const cfg = getAppConfig();
    const statusFilter = req.query.status ? String(req.query.status).trim() : '';
    const search = req.query.search ? String(req.query.search).trim().toLowerCase() : '';
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(5, parseInt(req.query.limit, 10) || 50));

    const all = getGlobalDeposits();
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
        return res.status(400).json({
          ok: false,
          success: false,
          error: 'INVALID_STATUS',
          message: `Status must be one of: ${ALLOWED_DEPOSIT_STATUSES.join(', ')}.`
        });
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

    res.json({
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
    });
  } catch (err) {
    res.status(500).json({
      ok: false,
      success: false,
      error: 'STORAGE_ERROR',
      message: 'Failed to load admin deposits.'
    });
  }
});

app.post('/api/admin/deposits/approve', async (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  const { depositId, adminNote } = req.body || {};
  const cleanDepositId = String(depositId || '').trim();
  if (!cleanDepositId) {
    return res.status(400).json({
      ok: false,
      success: false,
      error: 'MISSING_DEPOSIT_ID',
      message: 'depositId is required.'
    });
  }

  if (adminDepositLocks.has(cleanDepositId)) {
    return res.status(429).json({
      ok: false,
      success: false,
      error: 'APPROVAL_IN_PROGRESS',
      message: 'This deposit is currently being processed.'
    });
  }

  adminDepositLocks.add(cleanDepositId);
  try {
    const allDeposits = getGlobalDeposits();
    const record = allDeposits.find(d => d.id === cleanDepositId);
    if (!record) {
      return res.status(404).json({
        ok: false,
        success: false,
        error: 'DEPOSIT_NOT_FOUND',
        message: 'Deposit request not found.'
      });
    }

    if (record.status !== 'Pending Review' || record.credited) {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'ALREADY_PROCESSED',
        message: `Deposit is already in status ${record.status}.`
      });
    }

    const disk = loadDiskStore();
    if (disk[`zenivora:deposit:credited:${record.txid}`]) {
      return res.status(409).json({
        ok: false,
        success: false,
        error: 'TXID_ALREADY_CREDITED',
        message: 'This TXID has already been credited.'
      });
    }

    const chainCheck = await verifyBscUsdtDepositOnChain(record.txid, record.amount, record.depositAddress || SHARED_DEPOSIT_ADDRESS);
    if (!chainCheck.ok) {
      return res.status(chainCheck.status || 400).json({
        ok: false,
        success: false,
        error: chainCheck.error,
        message: chainCheck.message
      });
    }

    const state = getUserState(record.userId);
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
    if (idx >= 0) {
      state.deposits[idx] = updatedRecord;
    } else {
      state.deposits.unshift(updatedRecord);
    }

    const freshDisk = loadDiskStore();
    freshDisk[`zenivora:deposit:credited:${record.txid}`] = {
      depositId: cleanDepositId,
      userId: record.userId,
      amount: chainCheck.verifiedAmount,
      creditedAt: now
    };
    writeDiskStore(freshDisk);

    saveUserState(record.userId, state);
    upsertGlobalDeposit(updatedRecord);

    appendAuditLog({
      adminId: auth.adminId,
      authMethod: auth.authMethod,
      action: 'DEPOSIT_APPROVE',
      target: `deposit:${cleanDepositId} (user:${record.userId})`,
      previousValue: { status: record.status, lockedBalance: prevLocked },
      newValue: { status: updatedRecord.status, lockedBalance: state.lockedBalance, amount: chainCheck.verifiedAmount },
      reason: updatedRecord.adminNote || 'BSC on-chain verified and approved'
    });

    const notificationResult = await sendDepositSuccessNotification(updatedRecord, state);

    res.json({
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
    });
  } catch (err) {
    console.error('[Admin Deposit Approve Error]:', err);
    res.status(500).json({
      ok: false,
      success: false,
      error: 'STORAGE_ERROR',
      message: 'Failed to approve deposit.'
    });
  } finally {
    adminDepositLocks.delete(cleanDepositId);
  }
});

app.post('/api/admin/deposits/reject', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const { depositId, adminNote, reason } = req.body || {};
    const cleanDepositId = String(depositId || '').trim();
    if (!cleanDepositId) {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'MISSING_DEPOSIT_ID',
        message: 'depositId is required.'
      });
    }

    const rejectionReason = String(reason !== undefined ? reason : (adminNote || '')).trim();
    if (rejectionReason.length < 3) {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'REASON_REQUIRED',
        message: 'Rejection reason (minimum 3 characters) is required.'
      });
    }

    const allDeposits = getGlobalDeposits();
    const record = allDeposits.find(d => d.id === cleanDepositId);
    if (!record) {
      return res.status(404).json({
        ok: false,
        success: false,
        error: 'DEPOSIT_NOT_FOUND',
        message: 'Deposit request not found.'
      });
    }

    if (record.status !== 'Pending Review' || record.credited) {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'ALREADY_PROCESSED',
        message: `Deposit is already in status ${record.status}.`
      });
    }

    const state = getUserState(record.userId);
    const now = Date.now();
    const updatedRecord = {
      ...record,
      status: 'Rejected',
      updatedAt: now,
      adminNote: rejectionReason
    };

    const idx = state.deposits.findIndex(d => d.id === cleanDepositId);
    if (idx >= 0) {
      state.deposits[idx] = updatedRecord;
    } else {
      state.deposits.unshift(updatedRecord);
    }

    saveUserState(record.userId, state);
    upsertGlobalDeposit(updatedRecord);

    appendAuditLog({
      adminId: auth.adminId,
      authMethod: auth.authMethod,
      action: 'DEPOSIT_REJECT',
      target: `deposit:${cleanDepositId} (user:${record.userId})`,
      previousValue: { status: record.status },
      newValue: { status: 'Rejected' },
      reason: rejectionReason
    });

    sendTelegramNotification({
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
    }).catch(() => {});

    res.json({
      ok: true,
      success: true,
      deposit: updatedRecord,
      userBalance: state.balance,
      userLockedBalance: state.lockedBalance || 0.00
    });
  } catch (err) {
    console.error('[Admin Deposit Reject Error]:', err);
    res.status(500).json({
      ok: false,
      success: false,
      error: 'STORAGE_ERROR',
      message: 'Failed to reject deposit.'
    });
  }
});

// 5. Admin Withdrawal Review Routes
app.get('/api/admin/withdrawals', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const statusFilter = req.query.status ? String(req.query.status).trim() : '';
    const search = req.query.search ? String(req.query.search).trim().toLowerCase() : '';
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(5, parseInt(req.query.limit, 10) || 50));

    const all = getGlobalWithdrawals();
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
        return res.status(400).json({
          ok: false,
          success: false,
          error: 'INVALID_STATUS',
          message: `Status must be one of: ${ALLOWED_WITHDRAWAL_STATUSES.join(', ')}.`
        });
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

    res.json({
      ok: true,
      success: true,
      count: total,
      page: safePage,
      limit,
      totalPages,
      statusCounts,
      withdrawals: paged
    });
  } catch (err) {
    res.status(500).json({
      ok: false,
      success: false,
      error: 'STORAGE_ERROR',
      message: 'Failed to load admin withdrawal list.'
    });
  }
});

app.post('/api/admin/withdrawals/status', async (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const { withdrawalId, status: nextStatus, txHash, adminNote, reason } = req.body || {};
    const cleanWithdrawalId = String(withdrawalId || '').trim();
    if (!cleanWithdrawalId) {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'MISSING_WITHDRAWAL_ID',
        message: 'withdrawalId is required.'
      });
    }

    if (!ALLOWED_WITHDRAWAL_STATUSES.includes(nextStatus)) {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'INVALID_STATUS',
        message: `Status must be one of: ${ALLOWED_WITHDRAWAL_STATUSES.join(', ')}.`
      });
    }

    const noteStr = String(reason !== undefined ? reason : (adminNote || '')).trim();
    if (nextStatus === 'Rejected' && noteStr.length < 3) {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'REASON_REQUIRED',
        message: 'Rejection reason (minimum 3 characters) is required.'
      });
    }

    const cleanTxHash = txHash !== undefined && txHash !== null ? String(txHash).trim() : '';
    if (cleanTxHash && !/^0x[a-fA-F0-9]{64}$/.test(cleanTxHash)) {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'INVALID_TXHASH',
        message: 'Invalid transaction hash. Must start with 0x and be 66 hex characters.'
      });
    }

    if (adminWithdrawalLocks.has(cleanWithdrawalId)) {
      return res.status(429).json({
        ok: false,
        success: false,
        error: 'WITHDRAWAL_UPDATE_IN_PROGRESS',
        message: 'This withdrawal is currently being processed.'
      });
    }

    adminWithdrawalLocks.add(cleanWithdrawalId);
    try {
      const allWithdrawals = getGlobalWithdrawals();
      const record = allWithdrawals.find(w => w.id === cleanWithdrawalId);
      if (!record) {
        return res.status(404).json({
          ok: false,
          success: false,
          error: 'WITHDRAWAL_NOT_FOUND',
          message: 'Withdrawal request not found.'
        });
      }

      const allowedNext = WITHDRAWAL_TRANSITIONS[record.status] || [];
      if (!allowedNext.includes(nextStatus)) {
        return res.status(400).json({
          ok: false,
          success: false,
          error: 'INVALID_STATUS_TRANSITION',
          message: `Cannot change withdrawal status from ${record.status} to ${nextStatus}.`
        });
      }

      const state = getUserState(record.userId);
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
          state.balance = roundUsd(state.balance + updatedRecord.amount);
          state.reservedBalance = roundUsd(Math.max(0, (state.reservedBalance || 0) - updatedRecord.amount));
          updatedRecord.refunded = true;
        }
      } else if (nextStatus === 'Paid') {
        state.reservedBalance = roundUsd(Math.max(0, (state.reservedBalance || 0) - updatedRecord.amount));
      }

      const userIdx = state.withdrawals.findIndex(w => w.id === cleanWithdrawalId);
      if (userIdx >= 0) {
        state.withdrawals[userIdx] = updatedRecord;
      } else {
        state.withdrawals.unshift(updatedRecord);
      }

      saveUserState(record.userId, state);
      upsertGlobalWithdrawal(updatedRecord);

      appendAuditLog({
        adminId: auth.adminId,
        authMethod: auth.authMethod,
        action: `WITHDRAWAL_${nextStatus.toUpperCase()}`,
        target: `withdrawal:${cleanWithdrawalId} (user:${record.userId})`,
        previousValue: { status: record.status, balance: prevBal, reservedBalance: prevRes },
        newValue: { status: nextStatus, balance: state.balance, reservedBalance: state.reservedBalance, txHash: updatedRecord.txHash },
        reason: noteStr || `Withdrawal marked ${nextStatus}`
      });

      let notificationResult = null;
      if (nextStatus === 'Paid') {
        notificationResult = await sendWithdrawalSuccessPhotoNotification(updatedRecord, state);
      }

      res.json({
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
      });
    } finally {
      adminWithdrawalLocks.delete(cleanWithdrawalId);
    }
  } catch (err) {
    console.error('[Admin Withdrawal Status Error]:', err);
    res.status(500).json({
      ok: false,
      success: false,
      error: 'STORAGE_ERROR',
      message: 'Failed to update withdrawal status.'
    });
  }
});

app.post('/api/admin/withdrawals/txhash', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const { withdrawalId, txHash } = req.body || {};
    const cleanId = String(withdrawalId || '').trim();
    if (!cleanId) {
      return res.status(400).json({ ok: false, success: false, error: 'MISSING_WITHDRAWAL_ID', message: 'withdrawalId is required.' });
    }
    const cleanTxHash = String(txHash || '').trim();
    if (cleanTxHash && !/^0x[a-fA-F0-9]{64}$/.test(cleanTxHash)) {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'INVALID_TXHASH',
        message: 'Invalid transaction hash. Must start with 0x and be 66 hex characters.'
      });
    }

    const allWithdrawals = getGlobalWithdrawals();
    const record = allWithdrawals.find(w => w.id === cleanId);
    if (!record) {
      return res.status(404).json({ ok: false, success: false, error: 'WITHDRAWAL_NOT_FOUND', message: 'Withdrawal not found.' });
    }

    const prevHash = record.txHash || null;
    const updatedRecord = {
      ...record,
      txHash: cleanTxHash || null,
      updatedAt: Date.now()
    };

    const state = getUserState(record.userId);
    const userIdx = state.withdrawals.findIndex(w => w.id === cleanId);
    if (userIdx >= 0) state.withdrawals[userIdx] = updatedRecord;
    saveUserState(record.userId, state);
    upsertGlobalWithdrawal(updatedRecord);

    appendAuditLog({
      adminId: auth.adminId,
      authMethod: auth.authMethod,
      action: 'WITHDRAWAL_TXHASH_UPDATE',
      target: `withdrawal:${cleanId}`,
      previousValue: { txHash: prevHash },
      newValue: { txHash: updatedRecord.txHash },
      reason: 'Updated payout transaction hash'
    });

    res.json({ ok: true, success: true, withdrawal: updatedRecord });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to update txHash.' });
  }
});

// 6. Admin Mining & Farm Settings
app.post('/api/admin/mining-settings', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const { miningEnabled, freeMiningReward, miningTiers } = req.body || {};
    const cfg = getAppConfig();
    const previous = {
      miningEnabled: cfg.miningEnabled,
      freeMiningReward: cfg.freeMiningReward,
      miningTiers: cfg.miningTiers
    };

    const nextMiningEnabled = miningEnabled !== undefined ? Boolean(miningEnabled) : cfg.miningEnabled;
    const nextFreeReward = freeMiningReward !== undefined ? Number(freeMiningReward) : cfg.freeMiningReward;
    if (!Number.isFinite(nextFreeReward) || nextFreeReward < 0 || nextFreeReward > 100) {
      return res.status(400).json({ ok: false, success: false, error: 'INVALID_REWARD', message: 'Daily free mining amount must be between $0.00 and $100.00.' });
    }

    if (!Array.isArray(miningTiers) || miningTiers.length === 0) {
      return res.status(400).json({ ok: false, success: false, error: 'INVALID_TIERS', message: 'At least one mining tier is required.' });
    }

    const sanitizedTiers = [];
    for (let i = 0; i < miningTiers.length; i++) {
      const t = miningTiers[i] || {};
      const name = String(t.name || '').trim();
      const minAmount = Number(t.minAmount);
      const maxAmount = t.maxAmount === null || t.maxAmount === undefined || t.maxAmount === '' ? null : Number(t.maxAmount);
      const dailyRate = Number(t.dailyRate);

      if (!name) {
        return res.status(400).json({ ok: false, success: false, error: 'INVALID_TIER_NAME', message: `Tier #${i + 1} must have a name.` });
      }
      if (!Number.isFinite(minAmount) || minAmount <= 0) {
        return res.status(400).json({ ok: false, success: false, error: 'INVALID_TIER_MIN', message: `Tier "${name}" minimum amount must be greater than 0.` });
      }
      if (maxAmount !== null && (!Number.isFinite(maxAmount) || maxAmount <= minAmount)) {
        return res.status(400).json({ ok: false, success: false, error: 'INVALID_TIER_MAX', message: `Tier "${name}" max amount must exceed min amount.` });
      }
      if (!Number.isFinite(dailyRate) || dailyRate <= 0 || dailyRate > 100) {
        return res.status(400).json({ ok: false, success: false, error: 'INVALID_TIER_RATE', message: `Tier "${name}" daily rate must be between 0.01% and 100%.` });
      }

      sanitizedTiers.push({
        id: String(t.id || name.toLowerCase().replace(/[^a-z0-9]+/g, '_')).trim(),
        name,
        minAmount: roundUsd(minAmount),
        maxAmount: maxAmount !== null ? roundUsd(maxAmount) : null,
        dailyRate: Math.round(dailyRate * 100) / 100,
        enabled: t.enabled !== false
      });
    }

    // Check overlapping ranges among enabled tiers
    const enabledSorted = sanitizedTiers.filter(t => t.enabled).sort((a, b) => a.minAmount - b.minAmount);
    for (let i = 0; i < enabledSorted.length - 1; i++) {
      const cur = enabledSorted[i];
      const next = enabledSorted[i + 1];
      if (cur.maxAmount === null || cur.maxAmount >= next.minAmount) {
        return res.status(400).json({
          ok: false,
          success: false,
          error: 'OVERLAPPING_TIERS',
          message: `Enabled tier "${cur.name}" overlaps with "${next.name}". Set non-overlapping min/max ranges.`
        });
      }
    }

    const updated = saveAppConfig({
      ...cfg,
      miningEnabled: nextMiningEnabled,
      freeMiningReward: roundUsd(nextFreeReward),
      miningTiers: sanitizedTiers.sort((a, b) => a.minAmount - b.minAmount)
    });

    appendAuditLog({
      adminId: auth.adminId,
      authMethod: auth.authMethod,
      action: 'MINING_SETTINGS_UPDATE',
      target: 'config:mining',
      previousValue: previous,
      newValue: {
        miningEnabled: updated.miningEnabled,
        freeMiningReward: updated.freeMiningReward,
        miningTiers: updated.miningTiers
      },
      reason: 'Updated mining & farm configuration'
    });

    res.json({ ok: true, success: true, config: updated });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to save mining settings.' });
  }
});

// 7. Admin Task Management Routes
app.get('/api/admin/tasks', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const tasks = getTasksConfig();
    res.json({ ok: true, success: true, tasks });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to load tasks.' });
  }
});

app.post('/api/admin/tasks/save', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const { id, title, description, reward, url, verificationType, chatTarget, enabled } = req.body || {};
    const cleanTitle = String(title || '').trim();
    const cleanDesc = String(description || '').trim();
    const cleanUrl = String(url || '').trim();
    const parsedReward = Number(reward);

    if (!cleanTitle) {
      return res.status(400).json({ ok: false, success: false, error: 'INVALID_TITLE', message: 'Task title is required.' });
    }
    if (!cleanUrl || !/^https?:\/\/.+/i.test(cleanUrl)) {
      return res.status(400).json({ ok: false, success: false, error: 'INVALID_URL', message: 'Valid http/https destination URL is required.' });
    }
    if (!Number.isFinite(parsedReward) || parsedReward < 0 || parsedReward > 100) {
      return res.status(400).json({ ok: false, success: false, error: 'INVALID_REWARD', message: 'Task reward must be between 0 and 100 USDT.' });
    }

    const tasks = getTasksConfig();
    const cleanId = id ? String(id).trim() : `task_${Date.now().toString(36)}`;
    const idx = tasks.findIndex(t => t.id === cleanId);
    const vType = ['telegram_channel', 'telegram_group', 'link_visit', 'manual'].includes(verificationType)
      ? verificationType
      : 'telegram_channel';
    const resolvedChat = String(chatTarget || extractChatTargetFromUrl(cleanUrl) || '').trim();

    if ((vType === 'telegram_channel' || vType === 'telegram_group') && !resolvedChat) {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'INVALID_CHAT_TARGET',
        message: 'A Telegram @channel/group handle or t.me link is required for Telegram verification.'
      });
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

    if (idx >= 0) {
      tasks[idx] = savedTask;
    } else {
      tasks.push(savedTask);
    }

    const allSaved = saveTasksConfig(tasks);
    appendAuditLog({
      adminId: auth.adminId,
      authMethod: auth.authMethod,
      action: prevTask ? 'TASK_UPDATE' : 'TASK_CREATE',
      target: `task:${cleanId}`,
      previousValue: prevTask,
      newValue: savedTask,
      reason: prevTask ? `Updated task "${cleanTitle}"` : `Created task "${cleanTitle}"`
    });

    res.json({ ok: true, success: true, task: savedTask, tasks: allSaved });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to save task.' });
  }
});

app.post('/api/admin/tasks/delete', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const cleanId = String(req.body?.id || '').trim();
    if (!cleanId) {
      return res.status(400).json({ ok: false, success: false, error: 'MISSING_TASK_ID', message: 'Task id is required.' });
    }
    const tasks = getTasksConfig();
    const existing = tasks.find(t => t.id === cleanId);
    if (!existing) {
      return res.status(404).json({ ok: false, success: false, error: 'TASK_NOT_FOUND', message: 'Task not found.' });
    }
    const remaining = tasks.filter(t => t.id !== cleanId);
    saveTasksConfig(remaining);

    appendAuditLog({
      adminId: auth.adminId,
      authMethod: auth.authMethod,
      action: 'TASK_DELETE',
      target: `task:${cleanId}`,
      previousValue: existing,
      newValue: null,
      reason: `Deleted task "${existing.title}"`
    });

    res.json({ ok: true, success: true, tasks: remaining });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to delete task.' });
  }
});

// 8. Admin Referral Settings & Stats
app.get('/api/admin/referrals', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const cfg = getAppConfig();
    const users = listAllUsersFromDisk();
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

    res.json({
      ok: true,
      success: true,
      referralRates: cfg.referralRates,
      stats: {
        totalReferrers: referrers.length,
        totalReferrals: totalReferralCount,
        totalReferralEarnings
      },
      referrers
    });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to load referral stats.' });
  }
});

app.post('/api/admin/referral-settings', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const { level1, level2, level3, level4, level5 } = req.body || {};
    const rates = {
      level1: Number(level1),
      level2: Number(level2),
      level3: Number(level3),
      level4: Number(level4),
      level5: Number(level5)
    };
    for (const [k, v] of Object.entries(rates)) {
      if (!Number.isFinite(v) || v < 0 || v > 100) {
        return res.status(400).json({ ok: false, success: false, error: 'INVALID_RATE', message: `${k} rate must be between 0% and 100%.` });
      }
      rates[k] = Math.round(v * 100) / 100;
    }

    const cfg = getAppConfig();
    const prevRates = { ...cfg.referralRates };
    const updated = saveAppConfig({ ...cfg, referralRates: rates });

    appendAuditLog({
      adminId: auth.adminId,
      authMethod: auth.authMethod,
      action: 'REFERRAL_SETTINGS_UPDATE',
      target: 'config:referrals',
      previousValue: prevRates,
      newValue: updated.referralRates,
      reason: 'Updated 5-level referral commission rates'
    });

    res.json({ ok: true, success: true, referralRates: updated.referralRates });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to update referral settings.' });
  }
});

// 9. Admin Gift & Promotion Management
app.get('/api/admin/gifts', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const gifts = getGiftsConfig();
    res.json({ ok: true, success: true, gifts });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to load gift codes.' });
  }
});

app.post('/api/admin/gifts/save', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const { id, code: rawCode, reward, maxUses, expiresAt, enabled } = req.body || {};
    const code = String(rawCode || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
    if (!code || code.length < 3 || code.length > 32) {
      return res.status(400).json({ ok: false, success: false, error: 'INVALID_CODE', message: 'Gift code must be 3–32 alphanumeric characters.' });
    }
    const parsedReward = Number(reward);
    if (!Number.isFinite(parsedReward) || parsedReward <= 0 || parsedReward > 10000) {
      return res.status(400).json({ ok: false, success: false, error: 'INVALID_REWARD', message: 'Gift reward must be greater than $0.00.' });
    }
    const parsedMax = parseInt(maxUses, 10);
    if (!Number.isFinite(parsedMax) || parsedMax < 1) {
      return res.status(400).json({ ok: false, success: false, error: 'INVALID_MAX_USES', message: 'Max uses must be at least 1.' });
    }
    const parsedExpiry = expiresAt ? Number(expiresAt) : null;
    if (parsedExpiry !== null && !Number.isFinite(parsedExpiry)) {
      return res.status(400).json({ ok: false, success: false, error: 'INVALID_EXPIRY', message: 'Invalid expiry timestamp.' });
    }

    const gifts = getGiftsConfig();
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

    if (existingIdx >= 0) {
      gifts[existingIdx] = savedGift;
    } else {
      gifts.unshift(savedGift);
    }

    const allSaved = saveGiftsConfig(gifts);
    appendAuditLog({
      adminId: auth.adminId,
      authMethod: auth.authMethod,
      action: prev ? 'GIFT_UPDATE' : 'GIFT_CREATE',
      target: `gift:${savedGift.code}`,
      previousValue: prev ? { code: prev.code, reward: prev.reward, maxUses: prev.maxUses, enabled: prev.enabled } : null,
      newValue: { code: savedGift.code, reward: savedGift.reward, maxUses: savedGift.maxUses, enabled: savedGift.enabled },
      reason: prev ? `Updated gift code ${savedGift.code}` : `Created gift code ${savedGift.code}`
    });

    res.json({ ok: true, success: true, gift: savedGift, gifts: allSaved });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to save gift code.' });
  }
});

app.post('/api/admin/gifts/delete', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const cleanId = String(req.body?.id || '').trim();
    const gifts = getGiftsConfig();
    const existing = gifts.find(g => g.id === cleanId || g.code === cleanId);
    if (!existing) {
      return res.status(404).json({ ok: false, success: false, error: 'GIFT_NOT_FOUND', message: 'Gift code not found.' });
    }
    const remaining = gifts.filter(g => g.id !== existing.id);
    saveGiftsConfig(remaining);
    appendAuditLog({
      adminId: auth.adminId,
      authMethod: auth.authMethod,
      action: 'GIFT_DELETE',
      target: `gift:${existing.code}`,
      previousValue: { code: existing.code, reward: existing.reward, usedCount: existing.usedCount },
      newValue: null,
      reason: `Deleted gift code ${existing.code}`
    });
    res.json({ ok: true, success: true, gifts: remaining });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to delete gift code.' });
  }
});

app.get('/api/admin/notifications/check', async (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const verification = await verifyTelegramNotificationChannel();
    res.json({ ok: true, success: true, verification });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to verify notification channel.' });
  }
});

app.post('/api/admin/notifications/resolve-chat', async (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const result = await resolveTelegramChannelChatInfo(req.body?.channel || req.body?.username || '@zenivorapay');
    res.status(result.ok ? 200 : (result.status || 400)).json({
      ok: result.ok,
      success: result.ok,
      ...result
    });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to resolve channel chat ID.' });
  }
});

// 10. Admin App Settings & Announcements
app.get('/api/admin/settings', async (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const cfg = getAppConfig();
    const rawChatId = resolveNotificationChatId();
    const verifyTelegram = req.query.verifyTelegram === '1';
    const telegramVerification = verifyTelegram ? await verifyTelegramNotificationChannel() : null;
    res.json({
      ok: true,
      success: true,
      config: cfg,
      integrations: {
        telegramBotConfigured: Boolean(resolveTelegramBotToken()),
        notificationChatConfigured: Boolean(rawChatId),
        notificationChatMasked: rawChatId ? `${rawChatId.slice(0, 3)}***${rawChatId.slice(-2)}` : '',
        adminIdsCount: getConfiguredAdminIds().length,
        bscMinConfirmations: Math.max(1, parseInt(process.env.BSC_MIN_CONFIRMATIONS, 10) || DEFAULT_BSC_MIN_CONFIRMATIONS),
        telegramVerification
      }
    });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to load settings.' });
  }
});

app.post('/api/admin/settings', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const cfg = getAppConfig();
    const {
      maintenanceMode,
      maintenanceMessage,
      minDeposit,
      minWithdrawal,
      withdrawalFee,
      depositAddress,
      payoutChannelUrl,
      supportUrl,
      telegramNotifications
    } = req.body || {};

    const nextMinDep = minDeposit !== undefined ? Number(minDeposit) : cfg.minDeposit;
    const nextMinWd = minWithdrawal !== undefined ? Number(minWithdrawal) : cfg.minWithdrawal;
    const nextFeeWd = withdrawalFee !== undefined ? Number(withdrawalFee) : cfg.withdrawalFee;
    const nextAddress = depositAddress !== undefined ? String(depositAddress).trim() : cfg.depositAddress;

    if (!Number.isFinite(nextMinDep) || nextMinDep <= 0) {
      return res.status(400).json({ ok: false, success: false, error: 'INVALID_MIN_DEPOSIT', message: 'Minimum deposit must exceed $0.00.' });
    }
    if (!Number.isFinite(nextMinWd) || nextMinWd <= 0) {
      return res.status(400).json({ ok: false, success: false, error: 'INVALID_MIN_WITHDRAWAL', message: 'Minimum withdrawal must exceed $0.00.' });
    }
    if (!Number.isFinite(nextFeeWd) || nextFeeWd < 0) {
      return res.status(400).json({ ok: false, success: false, error: 'INVALID_WITHDRAWAL_FEE', message: 'Withdrawal fee cannot be negative.' });
    }
    if (!/^0x[a-fA-F0-9]{40}$/.test(nextAddress)) {
      return res.status(400).json({ ok: false, success: false, error: 'INVALID_DEPOSIT_ADDRESS', message: 'Deposit BEP20 address must be valid 42-char 0x address.' });
    }

    const prevSnapshot = {
      maintenanceMode: cfg.maintenanceMode,
      minDeposit: cfg.minDeposit,
      minWithdrawal: cfg.minWithdrawal,
      withdrawalFee: cfg.withdrawalFee,
      depositAddress: cfg.depositAddress,
      payoutChannelUrl: cfg.payoutChannelUrl,
      supportUrl: cfg.supportUrl
    };

    const updated = saveAppConfig({
      ...cfg,
      maintenanceMode: maintenanceMode !== undefined ? Boolean(maintenanceMode) : cfg.maintenanceMode,
      maintenanceMessage: maintenanceMessage !== undefined ? String(maintenanceMessage).trim() : cfg.maintenanceMessage,
      minDeposit: roundUsd(nextMinDep),
      minWithdrawal: roundUsd(nextMinWd),
      withdrawalFee: roundUsd(nextFeeWd),
      depositAddress: nextAddress,
      payoutChannelUrl: payoutChannelUrl !== undefined ? String(payoutChannelUrl).trim() : cfg.payoutChannelUrl,
      supportUrl: supportUrl !== undefined ? String(supportUrl).trim() : cfg.supportUrl,
      telegramNotifications: telegramNotifications && typeof telegramNotifications === 'object'
        ? {
            deposits: telegramNotifications.deposits !== false,
            withdrawals: telegramNotifications.withdrawals !== false,
            adminActions: telegramNotifications.adminActions !== false
          }
        : cfg.telegramNotifications
    });

    appendAuditLog({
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
    });

    res.json({ ok: true, success: true, config: updated });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to update settings.' });
  }
});

app.get('/api/admin/announcements', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const cfg = getAppConfig();
    res.json({ ok: true, success: true, announcement: cfg.announcement });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to load announcement.' });
  }
});

app.post('/api/admin/announcements/save', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const { title, text, published, expiresAt } = req.body || {};
    const cleanText = String(text || '').trim();
    if (published && !cleanText) {
      return res.status(400).json({ ok: false, success: false, error: 'TEXT_REQUIRED', message: 'Announcement text is required before publishing.' });
    }
    const cfg = getAppConfig();
    const prevAnn = { ...cfg.announcement };
    const nextAnn = {
      title: String(title || '').trim(),
      text: cleanText,
      published: Boolean(published),
      expiresAt: expiresAt ? Number(expiresAt) : null,
      updatedAt: Date.now()
    };

    saveAppConfig({ ...cfg, announcement: nextAnn });
    appendAuditLog({
      adminId: auth.adminId,
      authMethod: auth.authMethod,
      action: nextAnn.published ? 'ANNOUNCEMENT_PUBLISH' : 'ANNOUNCEMENT_UNPUBLISH',
      target: 'config:announcement',
      previousValue: prevAnn,
      newValue: nextAnn,
      reason: nextAnn.published ? 'Published announcement banner' : 'Unpublished/saved announcement'
    });

    res.json({ ok: true, success: true, announcement: nextAnn });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to save announcement.' });
  }
});

// 11. Admin Audit Log Route
app.get('/api/admin/audit-logs', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const actionFilter = String(req.query.action || '').trim().toUpperCase();
    const adminFilter = String(req.query.adminId || '').trim().toLowerCase();
    const fromDate = req.query.fromDate ? Date.parse(String(req.query.fromDate)) : null;
    const toDate = req.query.toDate ? Date.parse(String(req.query.toDate)) : null;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(5, parseInt(req.query.limit, 10) || 25));

    let logs = getAuditLogs();
    if (actionFilter) {
      logs = logs.filter(l => String(l.action || '').toUpperCase().includes(actionFilter));
    }
    if (adminFilter) {
      logs = logs.filter(l => String(l.adminId || '').toLowerCase().includes(adminFilter));
    }
    if (fromDate && Number.isFinite(fromDate)) {
      logs = logs.filter(l => (Number(l.timestamp) || 0) >= fromDate);
    }
    if (toDate && Number.isFinite(toDate)) {
      logs = logs.filter(l => (Number(l.timestamp) || 0) <= (toDate + 86399999));
    }

    const total = logs.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const safePage = Math.min(page, totalPages);
    const paged = logs.slice((safePage - 1) * limit, safePage * limit);

    res.json({
      ok: true,
      success: true,
      total,
      page: safePage,
      limit,
      totalPages,
      logs: paged
    });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to load audit logs.' });
  }
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

setInterval(() => {
  try {
    processAllMatureDeposits();
  } catch (e) {}
}, 60000);

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running at http://0.0.0.0:${PORT}`);
});
