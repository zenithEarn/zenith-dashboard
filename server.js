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

// Official Telegram tasks
const TASK_CHANNELS = {
  task_channel: '@ZenivoraUpdate',
  task_group: '@ZenivoraCommunity'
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

function normalizeDeposits(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter(item => item && typeof item === 'object' && item.id)
    .map(item => ({
      id: String(item.id),
      userId: String(item.userId || ''),
      amount: roundUsd(item.amount),
      txid: String(item.txid || '').toLowerCase(),
      depositAddress: SHARED_DEPOSIT_ADDRESS,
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

async function sendTelegramNotification({ eventTitle, userId, amount, txid, status, note }) {
  const botToken = (process.env.TELEGRAM_BOT_TOKEN || process.env.BOT_TOKEN || '').trim();
  const chatId = (
    process.env.TELEGRAM_NOTIFICATION_CHAT_ID ||
    process.env.TELEGRAM_ADMIN_CHAT_ID ||
    process.env.NOTIFICATION_CHANNEL_ID ||
    ''
  ).trim();
  if (!botToken || !chatId) {
    return { sent: false, reason: 'TELEGRAM_NOTIFICATION_NOT_CONFIGURED' };
  }

  const lines = [
    `<b>${eventTitle}</b>`,
    `User ID: <code>${String(userId || '')}</code>`,
    `Amount: <b>$${roundUsd(amount).toFixed(2)} USDT</b>`
  ];
  if (txid) {
    lines.push(`TXID: <code>${String(txid)}</code>`);
  }
  lines.push(`Status: <b>${String(status || '')}</b>`);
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
    console.warn('[Telegram Notification Error]:', err.message);
    return { sent: false, reason: 'NETWORK_ERROR' };
  }
}

async function verifyBscUsdtDepositOnChain(txid, expectedAmount) {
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

  const targetAddrLower = SHARED_DEPOSIT_ADDRESS.toLowerCase();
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
      message: `No USDT (BEP20) transfer to ${SHARED_DEPOSIT_ADDRESS} found in this transaction.`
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
      lockedBalance: 0.00,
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
      deposits: [],
      referralData: { referredBy: null, referrals: [] },
      tasks: {
        task_channel: { verified: false, claimed: false },
        task_group: { verified: false, claimed: false }
      }
    };
    disk[kvKey] = state;
    writeDiskStore(disk);
  }

  if (!Array.isArray(state.claimedTasks)) state.claimedTasks = [];
  if (typeof state.balance !== 'number') state.balance = roundUsd(parseFloat(state.balance) || 0.00);
  if (typeof state.lockedBalance !== 'number' || !Number.isFinite(state.lockedBalance)) state.lockedBalance = 0.00;
  if (typeof state.reservedBalance !== 'number' || !Number.isFinite(state.reservedBalance)) state.reservedBalance = 0.00;
  if (typeof state.totalEarned !== 'number') state.totalEarned = state.balance || 0.00;
  if (typeof state.nextFreeMiningClaimAt !== 'number') state.nextFreeMiningClaimAt = null;
  if (typeof state.lastFreeMiningClaimAt !== 'number') state.lastFreeMiningClaimAt = null;
  state.withdrawals = normalizeWithdrawals(state.withdrawals);
  state.deposits = normalizeDeposits(state.deposits);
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
  state.lockedBalance = roundUsd(typeof state.lockedBalance === 'number' ? state.lockedBalance : (parseFloat(state.lockedBalance) || 0.00));
  state.reservedBalance = roundUsd(typeof state.reservedBalance === 'number' ? state.reservedBalance : (parseFloat(state.reservedBalance) || 0.00));
  if (typeof state.totalEarned !== 'number') state.totalEarned = parseFloat(state.totalEarned) || state.balance;
  state.withdrawals = normalizeWithdrawals(state.withdrawals);
  state.deposits = normalizeDeposits(state.deposits);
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
        state.lockedBalance = roundUsd(Math.max(0, (state.lockedBalance || 0) - roundUsd(dep.amount)));
        state.balance = roundUsd((state.balance || 0) + roundUsd(dep.amount));

        const freshDisk = loadDiskStore();
        freshDisk[unlockGuardKey] = { depositId: dep.id, userId: state.userId, amount: dep.amount, unlockedAt: now };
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

// Task Status Route
app.get('/api/tasks/status', (req, res) => {
  try {
    const userId = req.query.userId || 'anonymous';
    const state = getUserState(userId);
    unlockMatureDepositsForUser(state);
    const freeMining = getFreeMiningTiming(state);
    res.json({
      ok: true,
      success: true,
      userId: state.userId,
      tasks: state.tasks,
      balance: state.balance,
      lockedBalance: state.lockedBalance || 0.00,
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
    unlockMatureDepositsForUser(state);
    const { minWithdrawal, withdrawalFee } = getWithdrawalConfig();
    res.json({
      ok: true,
      success: true,
      userId: state.userId,
      balance: state.balance,
      lockedBalance: state.lockedBalance || 0.00,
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
    unlockMatureDepositsForUser(state);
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
    sendTelegramNotification({
      eventTitle: 'New Withdrawal Request',
      userId: state.userId,
      amount: withdrawal.amount,
      status: withdrawal.status
    }).catch(() => {});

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

// Deposit Routes (BEP20 USDT)
app.get('/api/deposits', (req, res) => {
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
    unlockMatureDepositsForUser(state);
    const now = Date.now();

    res.json({
      ok: true,
      success: true,
      userId: state.userId,
      balance: state.balance,
      lockedBalance: state.lockedBalance || 0.00,
      reservedBalance: state.reservedBalance || 0.00,
      depositAddress: SHARED_DEPOSIT_ADDRESS,
      network: 'BNB Smart Chain (BEP20)',
      token: 'USDT',
      minDeposit: MIN_DEPOSIT_AMOUNT,
      lockHours: 120,
      serverTime: now,
      deposits: normalizeDeposits(state.deposits)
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

app.post('/api/deposits/request', (req, res) => {
  const { userId, amount: rawAmount, txid: rawTxid } = req.body || {};
  const cleanId = String(userId || '').trim().replace(/^tg_/, '').replace(/_tg$/, '');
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

  if (amount < MIN_DEPOSIT_AMOUNT) {
    return res.status(400).json({
      ok: false,
      success: false,
      error: 'BELOW_MINIMUM_DEPOSIT',
      message: `Minimum deposit amount is $${MIN_DEPOSIT_AMOUNT.toFixed(2)} USDT.`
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

    const state = getUserState(cleanId);
    const now = Date.now();
    const rand = Math.random().toString(36).slice(2, 8).toUpperCase();
    const deposit = {
      id: `DEP-${now}-${rand}`,
      userId: state.userId,
      amount,
      txid: trimmedTxid,
      depositAddress: SHARED_DEPOSIT_ADDRESS,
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

    state.deposits = [deposit, ...normalizeDeposits(state.deposits)];
    saveUserState(cleanId, state);
    upsertGlobalDeposit(deposit);

    sendTelegramNotification({
      eventTitle: 'New Deposit Request Submitted',
      userId: state.userId,
      amount: deposit.amount,
      txid: deposit.txid,
      status: deposit.status
    }).catch(() => {});

    res.status(201).json({
      ok: true,
      success: true,
      message: 'Deposit submitted and pending review.',
      balance: state.balance,
      lockedBalance: state.lockedBalance || 0.00,
      serverTime: now,
      deposit,
      deposits: state.deposits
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

// Admin Deposit Review Routes (secured via ADMIN_SECRET + BSC On-Chain Verification)
app.get('/api/admin/deposits', (req, res) => {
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
    processAllMatureDeposits();
    const statusFilter = req.query.status ? String(req.query.status).trim() : '';
    let list = getGlobalDeposits();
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
    res.json({
      ok: true,
      success: true,
      count: list.length,
      depositAddress: SHARED_DEPOSIT_ADDRESS,
      serverTime: Date.now(),
      deposits: list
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
  if (!auth.ok) {
    return res.status(auth.status).json({
      ok: false,
      success: false,
      error: auth.error,
      message: auth.message
    });
  }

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

    // Verify transaction directly on BNB Smart Chain before crediting
    const chainCheck = await verifyBscUsdtDepositOnChain(record.txid, record.amount);
    if (!chainCheck.ok) {
      return res.status(chainCheck.status || 400).json({
        ok: false,
        success: false,
        error: chainCheck.error,
        message: chainCheck.message
      });
    }

    const state = getUserState(record.userId);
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

    state.lockedBalance = roundUsd((state.lockedBalance || 0) + chainCheck.verifiedAmount);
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

    sendTelegramNotification({
      eventTitle: 'Deposit Approved (Locked 120h)',
      userId: record.userId,
      amount: updatedRecord.amount,
      txid: updatedRecord.txid,
      status: updatedRecord.status,
      note: updatedRecord.adminNote
    }).catch(() => {});

    res.json({
      ok: true,
      success: true,
      deposit: updatedRecord,
      userBalance: state.balance,
      userLockedBalance: state.lockedBalance
    });
  } catch (err) {
    console.error('[Admin Deposit Approve Error]:', err);
    res.status(500).json({
      ok: false,
      success: false,
      error: 'STORAGE_ERROR',
      message: 'Failed to approve deposit.'
    });
  }
});

app.post('/api/admin/deposits/reject', (req, res) => {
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
      adminNote: adminNote !== undefined && adminNote !== null ? String(adminNote).trim() : (record.adminNote || null)
    };

    const idx = state.deposits.findIndex(d => d.id === cleanDepositId);
    if (idx >= 0) {
      state.deposits[idx] = updatedRecord;
    } else {
      state.deposits.unshift(updatedRecord);
    }

    saveUserState(record.userId, state);
    upsertGlobalDeposit(updatedRecord);

    sendTelegramNotification({
      eventTitle: 'Deposit Rejected',
      userId: record.userId,
      amount: updatedRecord.amount,
      txid: updatedRecord.txid,
      status: updatedRecord.status,
      note: updatedRecord.adminNote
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

// Task Verify Route
app.post('/api/tasks/verify', async (req, res) => {
  try {
    const { taskId, task_id, userId } = req.body || {};
    const key = taskId || (task_id ? String(task_id) : 'task_channel');
    
    // Map numerical or string task ids to valid task keys
    const taskMap = {
      '1': 'task_channel',
      '2': 'task_group',
      'task_channel': 'task_channel',
      'task_group': 'task_group'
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
      'task_channel': 'task_channel',
      'task_group': 'task_group'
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

setInterval(() => {
  try {
    processAllMatureDeposits();
  } catch (e) {}
}, 60000);

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running at http://0.0.0.0:${PORT}`);
});

