import express from 'express';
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
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With, X-Admin-Secret');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  next();
});

app.use(express.json());
app.use(express.static(__dirname));

// The three official Telegram tasks
const TASK_CHANNELS = {
  task_channel: '@ZenivoraUpdate',
  task_group: '@ZenivoraCommunity',
  task_payout: '@ZenivoraWithdraw'
};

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

  const cleanUserId = String(userId || '').trim().replace(/^tg_/, '').replace(/_tg$/, '');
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

// Persistent user state store with disk backup
const DB_FILE = path.join(__dirname, 'user_store_db.json');

const userStore = new Map();

// Initialize from DB file if exists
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

// Canonical KV key format: zenivora:user:<telegramUserId>
function getCanonicalUserKey(userId) {
  const cleanId = String(userId || '').trim().replace(/^tg_/, '').replace(/_tg$/, '');
  return `zenivora:user:${cleanId}`;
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

const DEFAULT_MIN_WITHDRAWAL = 1.00;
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

function roundUsd(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + Number.EPSILON) * 100) / 100;
}

function getWithdrawalConfig() {
  const envMin = parseFloat(process.env.MIN_WITHDRAW_AMOUNT);
  const envFee = parseFloat(process.env.WITHDRAW_FEE);
  const minWithdrawal = Number.isFinite(envMin) && envMin > 0 ? roundUsd(envMin) : DEFAULT_MIN_WITHDRAWAL;
  const withdrawalFee = Number.isFinite(envFee) && envFee >= 0 ? roundUsd(envFee) : DEFAULT_WITHDRAWAL_FEE;
  return { minWithdrawal, withdrawalFee };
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

function verifyAdminRequest(req) {
  const configured = (process.env.ADMIN_SECRET || '').trim();
  if (!configured) {
    return {
      ok: false,
      status: 503,
      error: 'ADMIN_NOT_CONFIGURED',
      message: 'ADMIN_SECRET is not configured on the server.'
    };
  }
  const headerSecret = req.headers['x-admin-secret'];
  const authHeader = req.headers.authorization || '';
  const bearerSecret = authHeader.toLowerCase().startsWith('bearer ')
    ? authHeader.slice(7).trim()
    : '';
  const provided = String(headerSecret || bearerSecret || '').trim();
  if (!safeTimingEqual(provided, configured)) {
    return {
      ok: false,
      status: 401,
      error: 'UNAUTHORIZED',
      message: 'Invalid or missing admin credentials.'
    };
  }
  return { ok: true };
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

function getUserState(userId) {
  const cleanId = String(userId || '').trim().replace(/^tg_/, '').replace(/_tg$/, '');
  if (!cleanId || cleanId === 'anonymous' || cleanId === 'undefined' || cleanId === 'null') {
    throw new Error('INVALID_USER_ID: Valid Telegram user ID is required.');
  }

  const kvKey = getCanonicalUserKey(cleanId);
  const disk = loadDiskStore();

  let state = disk[kvKey] || disk[cleanId];
  if (!state) {
    state = {
      userId: cleanId,
      balance: 0.00,
      reservedBalance: 0.00,
      totalEarned: 0.00,
      totalReferrals: 0,
      miningPower: 0.00,
      wallet: null,
      createdAt: Date.now(),
      nextFreeMiningClaimAt: null,
      lastFreeMiningClaimAt: null,
      claimedTasks: [],
      rewardHistory: [],
      withdrawals: [],
      referralData: { referredBy: null, referrals: [] },
      tasks: {
        task_channel: { verified: false, claimed: false },
        task_group: { verified: false, claimed: false },
        task_payout: { verified: false, claimed: false }
      }
    };
    disk[kvKey] = state;
    writeDiskStore(disk);
  }

  if (!Array.isArray(state.claimedTasks)) state.claimedTasks = [];
  if (typeof state.balance !== 'number') state.balance = roundUsd(parseFloat(state.balance) || 0.00);
  if (typeof state.reservedBalance !== 'number' || !Number.isFinite(state.reservedBalance)) state.reservedBalance = 0.00;
  if (typeof state.totalEarned !== 'number') state.totalEarned = state.balance || 0.00;
  if (typeof state.nextFreeMiningClaimAt !== 'number') state.nextFreeMiningClaimAt = null;
  if (typeof state.lastFreeMiningClaimAt !== 'number') state.lastFreeMiningClaimAt = null;
  state.withdrawals = normalizeWithdrawals(state.withdrawals);
  return state;
}

function saveUserState(userId, state) {
  const cleanId = String(userId || '').trim().replace(/^tg_/, '').replace(/_tg$/, '');
  if (!cleanId || cleanId === 'anonymous' || cleanId === 'undefined' || cleanId === 'null') {
    throw new Error('INVALID_USER_ID: Valid Telegram user ID is required.');
  }

  const kvKey = getCanonicalUserKey(cleanId);
  const disk = loadDiskStore();

  if (!state.userId) state.userId = cleanId;
  if (!state.createdAt) state.createdAt = Date.now();
  state.balance = roundUsd(typeof state.balance === 'number' ? state.balance : (parseFloat(state.balance) || 0.00));
  state.reservedBalance = roundUsd(typeof state.reservedBalance === 'number' ? state.reservedBalance : (parseFloat(state.reservedBalance) || 0.00));
  if (typeof state.totalEarned !== 'number') state.totalEarned = parseFloat(state.totalEarned) || state.balance;
  state.withdrawals = normalizeWithdrawals(state.withdrawals);
  if (!Array.isArray(state.claimedTasks)) {
    state.claimedTasks = [];
    ['task_channel', 'task_group', 'task_payout'].forEach(tId => {
      if (state.tasks?.[tId]?.claimed) state.claimedTasks.push(tId);
    });
  }

  disk[kvKey] = state;
  // Also store cleanId for backward compat
  disk[cleanId] = state;
  writeDiskStore(disk);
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

// Task Status Route
app.get('/api/tasks/status', (req, res) => {
  try {
    const userId = req.query.userId || 'anonymous';
    const state = getUserState(userId);
    const freeMining = getFreeMiningTiming(state);
    res.json({
      ok: true,
      success: true,
      userId: state.userId,
      tasks: state.tasks,
      balance: state.balance,
      reservedBalance: state.reservedBalance || 0.00,
      totalEarned: state.totalEarned,
      totalReferrals: state.totalReferrals || 0,
      miningPower: state.miningPower || 0.00,
      wallet: state.wallet || null,
      createdAt: state.createdAt || null,
      claimedTasks: state.claimedTasks || [],
      ...freeMining
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: 'Internal server error' });
  }
});

// Free Mining Status Route
app.get('/api/mining/free/status', (req, res) => {
  try {
    const userId = req.query.userId || 'anonymous';
    const state = getUserState(userId);
    const freeMining = getFreeMiningTiming(state);
    res.json({
      ok: true,
      success: true,
      userId: state.userId,
      balance: state.balance,
      totalEarned: state.totalEarned,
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
  const { userId } = req.body || {};
  const cleanId = String(userId || '').trim().replace(/^tg_/, '').replace(/_tg$/, '');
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
    const now = Date.now();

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

    state.lastFreeMiningClaimAt = now;
    state.nextFreeMiningClaimAt = now + FREE_MINING_COOLDOWN_MS;
    state.balance = parseFloat((state.balance + FREE_MINING_REWARD).toFixed(2));
    state.totalEarned = parseFloat(((state.totalEarned || 0) + FREE_MINING_REWARD).toFixed(2));
    if (!Array.isArray(state.rewardHistory)) state.rewardHistory = [];
    state.rewardHistory.push({
      type: 'free_mining',
      taskId: 'free_mining',
      amount: FREE_MINING_REWARD,
      claimedAt: now,
      nextClaimAt: state.nextFreeMiningClaimAt
    });

    saveUserState(cleanId, state);

    const timing = getFreeMiningTiming(state, now);
    res.json({
      ok: true,
      success: true,
      claimed: true,
      reward: FREE_MINING_REWARD,
      newBalance: state.balance,
      balance: state.balance,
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

// Withdrawal Routes
app.get('/api/withdrawals', (req, res) => {
  try {
    const userId = req.query.userId;
    const cleanId = String(userId || '').trim().replace(/^tg_/, '').replace(/_tg$/, '');
    if (!cleanId || cleanId === 'anonymous' || cleanId === 'undefined' || cleanId === 'null') {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'INVALID_USER_ID',
        message: 'Valid Telegram user ID is required.'
      });
    }
    const state = getUserState(cleanId);
    const { minWithdrawal, withdrawalFee } = getWithdrawalConfig();
    res.json({
      ok: true,
      success: true,
      userId: state.userId,
      balance: state.balance,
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

app.post('/api/withdrawals/request', (req, res) => {
  const { userId, amount: rawAmount, wallet: rawWallet, requestId } = req.body || {};
  const cleanId = String(userId || '').trim().replace(/^tg_/, '').replace(/_tg$/, '');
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
    const { minWithdrawal, withdrawalFee } = getWithdrawalConfig();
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
      reservedBalance: state.reservedBalance,
      wallet: state.wallet,
      minWithdrawal,
      withdrawalFee,
      withdrawal,
      withdrawals: state.withdrawals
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

// Admin Withdrawal Review Routes (secured via ADMIN_SECRET)
app.get('/api/admin/withdrawals', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) {
    return res.status(auth.status).json({
      ok: false,
      success: false,
      error: auth.error,
      message: auth.message
    });
  }

  try {
    const statusFilter = req.query.status ? String(req.query.status).trim() : '';
    let list = getGlobalWithdrawals();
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
    res.json({
      ok: true,
      success: true,
      count: list.length,
      withdrawals: list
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

app.post('/api/admin/withdrawals/status', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) {
    return res.status(auth.status).json({
      ok: false,
      success: false,
      error: auth.error,
      message: auth.message
    });
  }

  try {
    const { withdrawalId, status: nextStatus, txHash, adminNote } = req.body || {};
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
    const now = Date.now();
    const updatedRecord = {
      ...record,
      status: nextStatus,
      txHash: txHash ? String(txHash).trim() : (record.txHash || null),
      adminNote: adminNote !== undefined && adminNote !== null ? String(adminNote).trim() : (record.adminNote || null),
      updatedAt: now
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

    res.json({
      ok: true,
      success: true,
      withdrawal: updatedRecord,
      userBalance: state.balance,
      userReservedBalance: state.reservedBalance
    });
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

// Task Verify Route
app.post('/api/tasks/verify', async (req, res) => {
  try {
    const { taskId, task_id, userId } = req.body || {};
    const key = taskId || (task_id ? String(task_id) : 'task_channel');
    
    // Map numerical or string task ids to valid task keys
    const taskMap = {
      '1': 'task_channel',
      '2': 'task_group',
      '3': 'task_payout',
      'task_channel': 'task_channel',
      'task_group': 'task_group',
      'task_payout': 'task_payout'
    };
    const targetKey = taskMap[key];
    if (!targetKey) {
      return res.status(400).json({
        ok: false,
        success: false,
        verified: false,
        error: 'INVALID_TASK',
        message: 'Invalid task identifier.'
      });
    }

    const state = getUserState(userId);
    if (!state.tasks[targetKey]) {
      state.tasks[targetKey] = { verified: false, claimed: false };
    }

    // If already verified or claimed, return success immediately
    if (state.tasks[targetKey].verified || state.tasks[targetKey].claimed) {
      return res.json({
        ok: true,
        success: true,
        verified: true,
        joined: true,
        claimed: state.tasks[targetKey].claimed
      });
    }

    const channel = TASK_CHANNELS[targetKey];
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

    // TELEGRAM_ERROR / other failure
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
  try {
    const { taskId, task_id, userId } = req.body || {};
    const key = taskId || (task_id ? String(task_id) : 'task_channel');

    const taskMap = {
      '1': 'task_channel',
      '2': 'task_group',
      '3': 'task_payout',
      'task_channel': 'task_channel',
      'task_group': 'task_group',
      'task_payout': 'task_payout'
    };
    const targetKey = taskMap[key];
    if (!targetKey) {
      return res.status(400).json({
        ok: false,
        success: false,
        claimed: false,
        error: 'INVALID_TASK',
        message: 'Invalid task identifier.'
      });
    }

    const state = getUserState(userId);
    if (!state.tasks[targetKey]) {
      state.tasks[targetKey] = { verified: false, claimed: false };
    }

    // Must be verified before reward can be claimed!
    if (!state.tasks[targetKey].verified && !state.tasks[targetKey].claimed) {
      return res.status(400).json({
        ok: false,
        success: false,
        claimed: false,
        error: 'NOT_VERIFIED',
        message: 'Please verify Telegram channel membership before claiming reward.'
      });
    }

    // Already claimed -> return current balance without duplicate crediting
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

    state.tasks[targetKey].claimed = true;
    state.tasks[targetKey].verified = true;
    if (!Array.isArray(state.claimedTasks)) state.claimedTasks = [];
    if (!state.claimedTasks.includes(targetKey)) {
      state.claimedTasks.push(targetKey);
    }
    state.balance = parseFloat((state.balance + 0.01).toFixed(2));
    state.totalEarned = parseFloat(((state.totalEarned || 0) + 0.01).toFixed(2));
    if (!Array.isArray(state.rewardHistory)) state.rewardHistory = [];
    state.rewardHistory.push({
      taskId: targetKey,
      amount: 0.01,
      claimedAt: Date.now()
    });

    saveUserState(userId, state);

    res.json({
      ok: true,
      success: true,
      claimed: true,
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

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running at http://0.0.0.0:${PORT}`);
});

