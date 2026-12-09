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

async function sendTelegramNotification({ eventTitle, userId, amount, txid, status, note, category = 'deposits' }, env) {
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

  const botToken = String(env?.TELEGRAM_BOT_TOKEN || env?.BOT_TOKEN || '').trim();
  const chatId = String(
    env?.TELEGRAM_NOTIFICATION_CHAT_ID ||
    env?.TELEGRAM_ADMIN_CHAT_ID ||
    env?.NOTIFICATION_CHANNEL_ID ||
    ''
  ).trim();
  if (!botToken || !chatId) {
    return { sent: false, reason: 'TELEGRAM_NOTIFICATION_NOT_CONFIGURED' };
  }

  const lines = [
    `<b>${eventTitle}</b>`,
    `User ID: <code>${String(userId || '')}</code>`
  ];
  if (amount !== undefined && amount !== null) {
    lines.push(`Amount: <b>$${roundUsd(amount).toFixed(2)} USDT</b>`);
  }
  if (txid) {
    lines.push(`TXID: <code>${String(txid)}</code>`);
  }
  if (status) {
    lines.push(`Status: <b>${String(status)}</b>`);
  }
  if (note) {
    lines.push(`Note: ${String(note).replace(/[<>&]/g, '')}`);
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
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
    return { sent: res.ok };
  } catch (err) {
    console.warn('[Telegram Notification Error]:', err?.message || err);
    return { sent: false, reason: 'NETWORK_ERROR' };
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
          amount: dep.amount,
          unlockedAt: now
        }));

        state.deposits[i] = updatedDep;
        state.lockedBalance = roundUsd(Math.max(0, (state.lockedBalance || 0) - roundUsd(dep.amount)));
        state.balance = roundUsd((state.balance || 0) + roundUsd(dep.amount));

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
        const cfg = await getAppConfig(env);
        const freeMining = getFreeMiningTiming(state);
        return jsonResponse({
          success: true,
          ok: true,
          userId: state.userId,
          balance: state.balance,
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

          runInBackground(ctx, sendTelegramNotification({
            eventTitle: 'New Withdrawal Request',
            userId: state.userId,
            amount: withdrawal.amount,
            status: withdrawal.status,
            category: 'withdrawals'
          }, env));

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
            withdrawals: state.withdrawals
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

          runInBackground(ctx, sendTelegramNotification({
            eventTitle: 'New Deposit Request Submitted',
            userId: state.userId,
            amount: deposit.amount,
            txid: deposit.txid,
            status: deposit.status,
            category: 'deposits'
          }, env));

          return jsonResponse({
            ok: true,
            success: true,
            message: 'Deposit submitted and pending review.',
            balance: state.balance,
            lockedBalance: state.lockedBalance || 0.00,
            serverTime: now,
            deposit,
            deposits: state.deposits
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

          runInBackground(ctx, sendTelegramNotification({
            eventTitle: 'Deposit Approved (Locked 120h)',
            userId: record.userId,
            amount: updatedRecord.amount,
            txid: updatedRecord.txid,
            status: updatedRecord.status,
            note: updatedRecord.adminNote,
            category: 'deposits'
          }, env));

          return jsonResponse({ ok: true, success: true, deposit: updatedRecord, userBalance: state.balance, userLockedBalance: state.lockedBalance }, 200);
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
            userId: record.userId,
            amount: updatedRecord.amount,
            txid: updatedRecord.txid,
            status: updatedRecord.status,
            note: rejectionReason,
            category: 'deposits'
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

        runInBackground(ctx, sendTelegramNotification({
          eventTitle: `Withdrawal ${nextStatus}`,
          userId: record.userId,
          amount: updatedRecord.amount,
          txid: updatedRecord.txHash,
          status: updatedRecord.status,
          note: updatedRecord.adminNote,
          category: 'withdrawals'
        }, env));

        return jsonResponse({ ok: true, success: true, withdrawal: updatedRecord, userBalance: state.balance, userReservedBalance: state.reservedBalance }, 200);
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

      if (pathname === '/api/admin/settings' && request.method === 'GET') {
        const auth = await verifyAdminRequest(request, env);
        if (!auth.ok) return authFailResponse(auth);

        const cfg = await getAppConfig(env);
        const rawChatId = String(env?.TELEGRAM_NOTIFICATION_CHAT_ID || env?.TELEGRAM_ADMIN_CHAT_ID || '').trim();
        const parsedMinConf = parseInt(env?.BSC_MIN_CONFIRMATIONS, 10);
        return jsonResponse({
          ok: true,
          success: true,
          config: cfg,
          integrations: {
            telegramBotConfigured: Boolean(String(env?.TELEGRAM_BOT_TOKEN || env?.BOT_TOKEN || '').trim()),
            notificationChatConfigured: Boolean(rawChatId),
            notificationChatMasked: rawChatId ? `${rawChatId.slice(0, 3)}***${rawChatId.slice(-2)}` : '',
            adminIdsCount: getConfiguredAdminIds(env).length,
            bscMinConfirmations: Math.max(1, Number.isFinite(parsedMinConf) ? parsedMinConf : DEFAULT_BSC_MIN_CONFIRMATIONS)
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
