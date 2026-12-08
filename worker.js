// Cloudflare Worker for Zenivora Telegram Task Verification
// Production Worker URL: https://zenith-backend.hamidalipq.workers.dev

const TASK_CHANNELS = {
  task_channel: '@ZenivoraUpdate',
  task_group: '@ZenivoraCommunity'
};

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

// Canonical KV key format: zenivora:user:<telegramUserId>
function getCanonicalUserKey(userId) {
  const cleanId = String(userId || '').trim().replace(/^tg_/, '').replace(/_tg$/, '');
  return `zenivora:user:${cleanId}`;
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

function runInBackground(ctx, promise) {
  const safePromise = Promise.resolve(promise).catch(() => {});
  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(safePromise);
  }
  return safePromise;
}

async function sendTelegramNotification({ eventTitle, userId, amount, txid, status, note }, env) {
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
    console.warn('[Telegram Notification Error]:', err?.message || err);
    return { sent: false, reason: 'NETWORK_ERROR' };
  }
}

async function verifyBscUsdtDepositOnChain(txid, expectedAmount, env) {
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

function getWithdrawalConfig(env) {
  const envMin = parseFloat(env?.MIN_WITHDRAW_AMOUNT);
  const envFee = parseFloat(env?.WITHDRAW_FEE);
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

function verifyAdminRequest(request, env) {
  const configured = String(env?.ADMIN_SECRET || '').trim();
  if (!configured) {
    return {
      ok: false,
      status: 503,
      error: 'ADMIN_NOT_CONFIGURED',
      message: 'ADMIN_SECRET is not configured on the Worker.'
    };
  }
  const headerSecret = request.headers.get('X-Admin-Secret') || request.headers.get('x-admin-secret');
  const authHeader = request.headers.get('Authorization') || request.headers.get('authorization') || '';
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

async function getGlobalWithdrawals(env) {
  const kv = getKV(env);
  if (!kv) {
    throw new Error('KV_NOT_BOUND: Cloudflare KV binding ZENIVORA_KV is unavailable.');
  }
  const raw = await kv.get(WITHDRAWAL_INDEX_KEY);
  if (!raw) return [];
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return normalizeWithdrawals(parsed);
}

async function saveWithdrawalRecord(record, env) {
  const kv = getKV(env);
  if (!kv) {
    throw new Error('KV_NOT_BOUND: Cloudflare KV binding ZENIVORA_KV is unavailable.');
  }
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
  if (!kv) {
    throw new Error('KV_NOT_BOUND: Cloudflare KV binding ZENIVORA_KV is unavailable.');
  }
  const raw = await kv.get(DEPOSIT_INDEX_KEY);
  if (!raw) return [];
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return normalizeDeposits(parsed);
}

async function saveDepositRecord(record, env) {
  const kv = getKV(env);
  if (!kv) {
    throw new Error('KV_NOT_BOUND: Cloudflare KV binding ZENIVORA_KV is unavailable.');
  }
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

function createDefaultUserState(cleanId) {
  return {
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
    referralData: {
      referredBy: null,
      referrals: []
    },
    tasks: {
      task_channel: { verified: false, claimed: false },
      task_group: { verified: false, claimed: false }
    }
  };
}

// Canonical persistent user state reader via Cloudflare KV (ZENIVORA_KV)
async function getUserState(userId, env) {
  const cleanId = String(userId || '').trim().replace(/^tg_/, '').replace(/_tg$/, '');
  if (!cleanId || cleanId === 'anonymous' || cleanId === 'undefined' || cleanId === 'null') {
    throw new Error('INVALID_USER_ID: A valid Telegram user ID is required.');
  }

  const kvKey = getCanonicalUserKey(cleanId);
  const kv = getKV(env);

  if (!kv) {
    console.error('[CRITICAL] ZENIVORA_KV binding is missing in environment.');
    throw new Error('KV_NOT_BOUND: Cloudflare KV binding ZENIVORA_KV is unavailable.');
  }

  let raw;
  try {
    raw = await kv.get(kvKey);
  } catch (err) {
    console.error(`[CRITICAL KV READ ERROR for ${cleanId}]:`, err);
    throw new Error(`KV_READ_ERROR: Failed to read persistent user data from KV: ${err.message}`);
  }

  // Brand-new user: key does not exist yet in KV
  if (!raw) {
    return createDefaultUserState(cleanId);
  }

  let data;
  try {
    data = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch (parseErr) {
    console.error(`[CRITICAL KV JSON CORRUPT for ${cleanId}]:`, parseErr);
    throw new Error('KV_DATA_CORRUPT: Failed to parse user data from KV.');
  }

  if (!data || typeof data !== 'object') {
    throw new Error('KV_DATA_INVALID: Unexpected data structure in KV.');
  }

  const claimedTasks = Array.isArray(data.claimedTasks) ? [...data.claimedTasks] : [];

  const tasks = {
    task_channel: {
      verified: Boolean(data.tasks?.task_channel?.verified || claimedTasks.includes('task_channel')),
      claimed: Boolean(data.tasks?.task_channel?.claimed || claimedTasks.includes('task_channel'))
    },
    task_group: {
      verified: Boolean(data.tasks?.task_group?.verified || claimedTasks.includes('task_group')),
      claimed: Boolean(data.tasks?.task_group?.claimed || claimedTasks.includes('task_group'))
    },
    task_payout: {
      verified: Boolean(data.tasks?.task_payout?.verified || claimedTasks.includes('task_payout')),
      claimed: Boolean(data.tasks?.task_payout?.claimed || claimedTasks.includes('task_payout'))
    }
  };

  ['task_channel', 'task_group', 'task_payout'].forEach(tId => {
    if (tasks[tId].claimed && !claimedTasks.includes(tId)) {
      claimedTasks.push(tId);
    }
  });

  return {
    userId: cleanId,
    balance: roundUsd(typeof data.balance === 'number' ? data.balance : (parseFloat(data.balance) || 0.00)),
    lockedBalance: roundUsd(typeof data.lockedBalance === 'number' ? data.lockedBalance : (parseFloat(data.lockedBalance) || 0.00)),
    reservedBalance: roundUsd(typeof data.reservedBalance === 'number' ? data.reservedBalance : (parseFloat(data.reservedBalance) || 0.00)),
    totalEarned: typeof data.totalEarned === 'number' ? data.totalEarned : (parseFloat(data.totalEarned) || (typeof data.balance === 'number' ? data.balance : 0.00)),
    totalReferrals: typeof data.totalReferrals === 'number' ? data.totalReferrals : (parseInt(data.totalReferrals) || 0),
    miningPower: typeof data.miningPower === 'number' ? data.miningPower : (parseFloat(data.miningPower) || 0.00),
    wallet: data.wallet || null,
    createdAt: data.createdAt || data.created_at || Date.now(),
    nextFreeMiningClaimAt: typeof data.nextFreeMiningClaimAt === 'number' ? data.nextFreeMiningClaimAt : null,
    lastFreeMiningClaimAt: typeof data.lastFreeMiningClaimAt === 'number' ? data.lastFreeMiningClaimAt : null,
    claimedTasks: claimedTasks,
    rewardHistory: Array.isArray(data.rewardHistory) ? data.rewardHistory : [],
    withdrawals: normalizeWithdrawals(data.withdrawals),
    deposits: normalizeDeposits(data.deposits),
    referralData: data.referralData || { referredBy: null, referrals: [] },
    tasks: tasks
  };
}

// Canonical persistent user state writer via Cloudflare KV (ZENIVORA_KV)
async function saveUserState(userId, state, env) {
  const cleanId = String(userId || '').trim().replace(/^tg_/, '').replace(/_tg$/, '');
  if (!cleanId || cleanId === 'anonymous' || cleanId === 'undefined' || cleanId === 'null') {
    throw new Error('INVALID_USER_ID: A valid Telegram user ID is required.');
  }

  const kvKey = getCanonicalUserKey(cleanId);
  const kv = getKV(env);

  if (!kv) {
    console.error('[CRITICAL] ZENIVORA_KV binding is missing in environment.');
    throw new Error('KV_NOT_BOUND: Cloudflare KV binding ZENIVORA_KV is unavailable.');
  }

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

  // Atomically await PUT directly: response must NOT return before write succeeds
  await kv.put(kvKey, JSON.stringify(state));
}

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Requested-With, X-Admin-Secret',
  'Content-Type': 'application/json'
};

// Safe JSON Response Helper: Guaranteed to ALWAYS return a valid Response instance
function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: corsHeaders
  });
}

async function verifyTelegramMembershipWithBot(channelUsername, userId, botToken) {
  // Check secret configuration
  if (!botToken) {
    return {
      status: 'CONFIG_ERROR',
      error: 'CONFIG_ERROR',
      message: 'Worker secret TELEGRAM_BOT_TOKEN is not configured.'
    };
  }

  // Check valid user ID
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
      // Telegram returns "user not found" or "PARTICIPANT_ID_INVALID" when the user has never joined
      if (description.includes('user not found') || description.includes('participant') || description.includes('not a member')) {
        return {
          status: 'NOT_JOINED',
          joined: false,
          error: 'NOT_JOINED',
          message: 'Please join the Telegram channel first.'
        };
      }

      // Safe diagnostic error without exposing bot token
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

export default {
  async fetch(request, env, ctx) {
    try {
      // 1. Guaranteed OPTIONS handling for CORS preflight
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: corsHeaders });
      }

      const url = new URL(request.url);
      const pathname = url.pathname.replace(/\/$/, '') || '/';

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

        let state;
        try {
          state = await getUserState(userId, env);
          await unlockMatureDepositsForUser(state, env);
        } catch (err) {
          console.error('[Status Route Error]:', err);
          return jsonResponse({
            success: false,
            ok: false,
            error: 'STORAGE_ERROR',
            message: `Failed to load user state: ${err.message}`
          }, 500);
        }

        const freeMining = getFreeMiningTiming(state);
        return jsonResponse({
          success: true,
          ok: true,
          userId: state.userId,
          tasks: state.tasks,
          balance: state.balance,
          lockedBalance: state.lockedBalance || 0.00,
          reservedBalance: state.reservedBalance || 0.00,
          totalEarned: state.totalEarned,
          totalReferrals: state.totalReferrals,
          miningPower: state.miningPower,
          wallet: state.wallet || null,
          createdAt: state.createdAt || null,
          claimedTasks: state.claimedTasks || [],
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

        let state;
        try {
          state = await getUserState(userId, env);
        } catch (err) {
          return jsonResponse({
            success: false,
            ok: false,
            error: 'STORAGE_ERROR',
            message: `Failed to load user state: ${err.message}`
          }, 500);
        }

        const freeMining = getFreeMiningTiming(state);
        return jsonResponse({
          success: true,
          ok: true,
          userId: state.userId,
          balance: state.balance,
          totalEarned: state.totalEarned,
          ...freeMining
        }, 200);
      }

      // 2a-2. POST /api/mining/free/claim
      if (pathname === '/api/mining/free/claim' && request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const { userId } = body;
        const cleanId = String(userId || '').trim().replace(/^tg_/, '').replace(/_tg$/, '');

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

          try {
            await saveUserState(cleanId, state, env);
          } catch (writeErr) {
            console.error(`[CRITICAL KV WRITE FAILURE on free mining claim for ${cleanId}]:`, writeErr);
            return jsonResponse({
              success: false,
              ok: false,
              claimed: false,
              error: 'PERSISTENCE_FAILED',
              message: 'Failed to write free mining claim to persistent storage. Reward was not credited.'
            }, 500);
          }

          const timing = getFreeMiningTiming(state, now);
          return jsonResponse({
            success: true,
            ok: true,
            claimed: true,
            reward: FREE_MINING_REWARD,
            newBalance: state.balance,
            balance: state.balance,
            totalEarned: state.totalEarned,
            ...timing
          }, 200);
        } catch (err) {
          console.error('[Free Mining Claim Error]:', err);
          return jsonResponse({
            success: false,
            ok: false,
            claimed: false,
            error: 'STORAGE_ERROR',
            message: `Failed to process free mining claim: ${err.message}`
          }, 500);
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
        let state;
        try {
          state = await getUserState(userId, env);
        } catch (err) {
          return jsonResponse({ ok: false, error: 'STORAGE_ERROR', message: err.message }, 500);
        }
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
        if (!userId || String(userId).trim() === '' || String(userId).trim() === 'anonymous') {
          return jsonResponse({ ok: false, error: 'INVALID_USER_ID', message: 'Valid Telegram user ID is required.' }, 400);
        }
        let state;
        try {
          state = await getUserState(userId, env);
          state.wallet = wallet.trim();
          await saveUserState(userId, state, env);
        } catch (err) {
          return jsonResponse({ ok: false, error: 'STORAGE_ERROR', message: err.message }, 500);
        }
        return jsonResponse({
          ok: true,
          wallet: state.wallet,
          balance: state.balance,
          totalEarned: state.totalEarned,
          createdAt: state.createdAt || null
        }, 200);
      }

      // 2d. GET /api/withdrawals
      if (pathname === '/api/withdrawals' && request.method === 'GET') {
        const userId = url.searchParams.get('userId');
        const cleanId = String(userId || '').trim().replace(/^tg_/, '').replace(/_tg$/, '');
        if (!cleanId || cleanId === 'anonymous' || cleanId === 'undefined' || cleanId === 'null') {
          return jsonResponse({
            ok: false,
            success: false,
            error: 'INVALID_USER_ID',
            message: 'Valid Telegram user ID is required.'
          }, 400);
        }

        let state;
        try {
          state = await getUserState(cleanId, env);
          await unlockMatureDepositsForUser(state, env);
        } catch (err) {
          return jsonResponse({
            ok: false,
            success: false,
            error: 'STORAGE_ERROR',
            message: `Failed to load withdrawal data: ${err.message}`
          }, 500);
        }

        const { minWithdrawal, withdrawalFee } = getWithdrawalConfig(env);
        return jsonResponse({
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
        }, 200);
      }

      // 2e. POST /api/withdrawals/request
      if (pathname === '/api/withdrawals/request' && request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const { userId, amount: rawAmount, wallet: rawWallet, requestId } = body;
        const cleanId = String(userId || '').trim().replace(/^tg_/, '').replace(/_tg$/, '');

        if (!cleanId || cleanId === 'anonymous' || cleanId === 'undefined' || cleanId === 'null') {
          return jsonResponse({
            ok: false,
            success: false,
            error: 'INVALID_USER_ID',
            message: 'Valid Telegram user ID is required.'
          }, 400);
        }

        if (activeWithdrawalRequests.has(cleanId)) {
          return jsonResponse({
            ok: false,
            success: false,
            error: 'WITHDRAWAL_IN_PROGRESS',
            message: 'Another withdrawal request is currently processing. Please wait.'
          }, 429);
        }

        activeWithdrawalRequests.add(cleanId);
        try {
          const state = await getUserState(cleanId, env);
          await unlockMatureDepositsForUser(state, env);
          const { minWithdrawal, withdrawalFee } = getWithdrawalConfig(env);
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
            return jsonResponse({
              ok: false,
              success: false,
              error: 'INVALID_WALLET',
              message: 'Invalid BEP20 wallet address. Must start with 0x and be 42 characters long.'
            }, 400);
          }

          const parsedAmount = Number(rawAmount);
          if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
            return jsonResponse({
              ok: false,
              success: false,
              error: 'INVALID_AMOUNT',
              message: 'Please enter a valid withdrawal amount.'
            }, 400);
          }

          const amount = roundUsd(parsedAmount);
          if (Math.abs(parsedAmount - amount) > 0.0001) {
            return jsonResponse({
              ok: false,
              success: false,
              error: 'INVALID_AMOUNT_PRECISION',
              message: 'Withdrawal amount can have at most 2 decimal places.'
            }, 400);
          }

          if (amount < minWithdrawal) {
            return jsonResponse({
              ok: false,
              success: false,
              error: 'BELOW_MINIMUM',
              message: `Minimum withdrawal amount is $${minWithdrawal.toFixed(2)} USDT.`
            }, 400);
          }

          if (amount <= withdrawalFee) {
            return jsonResponse({
              ok: false,
              success: false,
              error: 'AMOUNT_TOO_LOW',
              message: `Withdrawal amount must exceed the $${withdrawalFee.toFixed(2)} USDT fee.`
            }, 400);
          }

          if (amount > state.balance) {
            return jsonResponse({
              ok: false,
              success: false,
              error: 'INSUFFICIENT_BALANCE',
              message: `Insufficient available balance. Available: $${state.balance.toFixed(2)} USDT.`
            }, 400);
          }

          const now = Date.now();
          const rapidDup = state.withdrawals.find(w =>
            w.status === 'Pending' &&
            w.amount === amount &&
            w.wallet.toLowerCase() === trimmedWallet.toLowerCase() &&
            (now - w.createdAt) < 10000
          );
          if (rapidDup) {
            return jsonResponse({
              ok: false,
              success: false,
              error: 'DUPLICATE_WITHDRAWAL',
              message: 'A matching pending withdrawal was just submitted. Please wait before retrying.',
              withdrawal: rapidDup
            }, 409);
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

          try {
            await saveUserState(cleanId, state, env);
            await saveWithdrawalRecord(withdrawal, env);
          } catch (writeErr) {
            console.error(`[CRITICAL KV WRITE FAILURE on withdrawal for ${cleanId}]:`, writeErr);
            return jsonResponse({
              ok: false,
              success: false,
              error: 'PERSISTENCE_FAILED',
              message: 'Failed to save withdrawal request to persistent storage. Balance was not deducted.'
            }, 500);
          }

          runInBackground(ctx, sendTelegramNotification({
            eventTitle: 'New Withdrawal Request',
            userId: state.userId,
            amount: withdrawal.amount,
            status: withdrawal.status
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
        } catch (err) {
          console.error('[Withdrawal Request Error]:', err);
          return jsonResponse({
            ok: false,
            success: false,
            error: 'STORAGE_ERROR',
            message: `Failed to process withdrawal request: ${err.message}`
          }, 500);
        } finally {
          activeWithdrawalRequests.delete(cleanId);
        }
      }

      // 2f. GET /api/admin/withdrawals (secured via ADMIN_SECRET)
      if (pathname === '/api/admin/withdrawals' && request.method === 'GET') {
        const auth = verifyAdminRequest(request, env);
        if (!auth.ok) {
          return jsonResponse({
            ok: false,
            success: false,
            error: auth.error,
            message: auth.message
          }, auth.status);
        }

        try {
          const statusFilter = (url.searchParams.get('status') || '').trim();
          let list = await getGlobalWithdrawals(env);
          if (statusFilter) {
            if (!ALLOWED_WITHDRAWAL_STATUSES.includes(statusFilter)) {
              return jsonResponse({
                ok: false,
                success: false,
                error: 'INVALID_STATUS',
                message: `Status must be one of: ${ALLOWED_WITHDRAWAL_STATUSES.join(', ')}.`
              }, 400);
            }
            list = list.filter(w => w.status === statusFilter);
          }
          return jsonResponse({
            ok: true,
            success: true,
            count: list.length,
            withdrawals: list
          }, 200);
        } catch (err) {
          return jsonResponse({
            ok: false,
            success: false,
            error: 'STORAGE_ERROR',
            message: `Failed to load admin withdrawals: ${err.message}`
          }, 500);
        }
      }

      // 2g. POST /api/admin/withdrawals/status (secured via ADMIN_SECRET)
      if (pathname === '/api/admin/withdrawals/status' && request.method === 'POST') {
        const auth = verifyAdminRequest(request, env);
        if (!auth.ok) {
          return jsonResponse({
            ok: false,
            success: false,
            error: auth.error,
            message: auth.message
          }, auth.status);
        }

        const body = await request.json().catch(() => ({}));
        const { withdrawalId, status: nextStatus, txHash, adminNote } = body;
        const cleanWithdrawalId = String(withdrawalId || '').trim();
        if (!cleanWithdrawalId) {
          return jsonResponse({
            ok: false,
            success: false,
            error: 'MISSING_WITHDRAWAL_ID',
            message: 'withdrawalId is required.'
          }, 400);
        }

        if (!ALLOWED_WITHDRAWAL_STATUSES.includes(nextStatus)) {
          return jsonResponse({
            ok: false,
            success: false,
            error: 'INVALID_STATUS',
            message: `Status must be one of: ${ALLOWED_WITHDRAWAL_STATUSES.join(', ')}.`
          }, 400);
        }

        try {
          const kv = getKV(env);
          if (!kv) {
            throw new Error('KV_NOT_BOUND: Cloudflare KV binding ZENIVORA_KV is unavailable.');
          }
          let record = null;
          const directRaw = await kv.get(`zenivora:withdrawal:${cleanWithdrawalId}`);
          if (directRaw) {
            record = typeof directRaw === 'string' ? JSON.parse(directRaw) : directRaw;
          } else {
            const allWithdrawals = await getGlobalWithdrawals(env);
            record = allWithdrawals.find(w => w.id === cleanWithdrawalId) || null;
          }

          if (!record) {
            return jsonResponse({
              ok: false,
              success: false,
              error: 'WITHDRAWAL_NOT_FOUND',
              message: 'Withdrawal request not found.'
            }, 404);
          }

          const allowedNext = WITHDRAWAL_TRANSITIONS[record.status] || [];
          if (!allowedNext.includes(nextStatus)) {
            return jsonResponse({
              ok: false,
              success: false,
              error: 'INVALID_STATUS_TRANSITION',
              message: `Cannot change withdrawal status from ${record.status} to ${nextStatus}.`
            }, 400);
          }

          const state = await getUserState(record.userId, env);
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
              state.balance = roundUsd(state.balance + roundUsd(updatedRecord.amount));
              state.reservedBalance = roundUsd(Math.max(0, (state.reservedBalance || 0) - roundUsd(updatedRecord.amount)));
              updatedRecord.refunded = true;
            }
          } else if (nextStatus === 'Paid') {
            state.reservedBalance = roundUsd(Math.max(0, (state.reservedBalance || 0) - roundUsd(updatedRecord.amount)));
          }

          const userIdx = state.withdrawals.findIndex(w => w.id === cleanWithdrawalId);
          if (userIdx >= 0) {
            state.withdrawals[userIdx] = updatedRecord;
          } else {
            state.withdrawals.unshift(updatedRecord);
          }

          await saveUserState(record.userId, state, env);
          await saveWithdrawalRecord(updatedRecord, env);

          return jsonResponse({
            ok: true,
            success: true,
            withdrawal: updatedRecord,
            userBalance: state.balance,
            userReservedBalance: state.reservedBalance
          }, 200);
        } catch (err) {
          console.error('[Admin Withdrawal Status Error]:', err);
          return jsonResponse({
            ok: false,
            success: false,
            error: 'STORAGE_ERROR',
            message: `Failed to update withdrawal status: ${err.message}`
          }, 500);
        }
      }

      // 2h. GET /api/deposits
      if (pathname === '/api/deposits' && request.method === 'GET') {
        const userId = url.searchParams.get('userId');
        const cleanId = String(userId || '').trim().replace(/^tg_/, '').replace(/_tg$/, '');
        if (!cleanId || cleanId === 'anonymous' || cleanId === 'undefined' || cleanId === 'null') {
          return jsonResponse({
            ok: false,
            success: false,
            error: 'INVALID_USER_ID',
            message: 'Valid Telegram user ID is required.'
          }, 400);
        }

        try {
          const state = await getUserState(cleanId, env);
          await unlockMatureDepositsForUser(state, env);
          const now = Date.now();
          return jsonResponse({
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
          }, 200);
        } catch (err) {
          return jsonResponse({
            ok: false,
            success: false,
            error: 'STORAGE_ERROR',
            message: `Failed to load deposit data: ${err.message}`
          }, 500);
        }
      }

      // 2i. POST /api/deposits/request
      if (pathname === '/api/deposits/request' && request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const { userId, amount: rawAmount, txid: rawTxid } = body;
        const cleanId = String(userId || '').trim().replace(/^tg_/, '').replace(/_tg$/, '');

        if (!cleanId || cleanId === 'anonymous' || cleanId === 'undefined' || cleanId === 'null') {
          return jsonResponse({
            ok: false,
            success: false,
            error: 'INVALID_USER_ID',
            message: 'Valid Telegram user ID is required.'
          }, 400);
        }

        const trimmedTxid = typeof rawTxid === 'string' ? rawTxid.trim().toLowerCase() : '';
        if (!/^0x[a-f0-9]{64}$/.test(trimmedTxid)) {
          return jsonResponse({
            ok: false,
            success: false,
            error: 'INVALID_TXID',
            message: 'Invalid TXID. Must be a 66-character BNB Smart Chain transaction hash starting with 0x.'
          }, 400);
        }

        const parsedAmount = Number(rawAmount);
        if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
          return jsonResponse({
            ok: false,
            success: false,
            error: 'INVALID_AMOUNT',
            message: 'Please enter a valid USDT deposit amount.'
          }, 400);
        }

        const amount = roundUsd(parsedAmount);
        if (Math.abs(parsedAmount - amount) > 0.0001) {
          return jsonResponse({
            ok: false,
            success: false,
            error: 'INVALID_AMOUNT_PRECISION',
            message: 'Deposit amount can have at most 2 decimal places.'
          }, 400);
        }

        if (amount < MIN_DEPOSIT_AMOUNT) {
          return jsonResponse({
            ok: false,
            success: false,
            error: 'BELOW_MINIMUM_DEPOSIT',
            message: `Minimum deposit amount is $${MIN_DEPOSIT_AMOUNT.toFixed(2)} USDT.`
          }, 400);
        }

        if (activeDepositTxLocks.has(trimmedTxid)) {
          return jsonResponse({
            ok: false,
            success: false,
            error: 'DEPOSIT_IN_PROGRESS',
            message: 'This transaction is already being processed. Please wait.'
          }, 429);
        }

        activeDepositTxLocks.add(trimmedTxid);
        try {
          const kv = getKV(env);
          if (!kv) {
            throw new Error('KV_NOT_BOUND: Cloudflare KV binding ZENIVORA_KV is unavailable.');
          }
          const existingTxId = await kv.get(`zenivora:deposit:tx:${trimmedTxid}`);
          const allDeposits = await getGlobalDeposits(env);
          const existingGlobal = existingTxId
            ? (allDeposits.find(d => d.id === existingTxId) || { id: existingTxId, txid: trimmedTxid })
            : allDeposits.find(d => d.txid === trimmedTxid);

          if (existingGlobal) {
            return jsonResponse({
              ok: false,
              success: false,
              error: 'DUPLICATE_TXID',
              message: 'This TXID has already been submitted.',
              deposit: existingGlobal
            }, 409);
          }

          const state = await getUserState(cleanId, env);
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

          try {
            await saveUserState(cleanId, state, env);
            await saveDepositRecord(deposit, env);
          } catch (writeErr) {
            console.error(`[CRITICAL KV WRITE FAILURE on deposit for ${cleanId}]:`, writeErr);
            return jsonResponse({
              ok: false,
              success: false,
              error: 'PERSISTENCE_FAILED',
              message: 'Failed to save deposit request to persistent storage.'
            }, 500);
          }

          runInBackground(ctx, sendTelegramNotification({
            eventTitle: 'New Deposit Request Submitted',
            userId: state.userId,
            amount: deposit.amount,
            txid: deposit.txid,
            status: deposit.status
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
        } catch (err) {
          console.error('[Deposit Request Error]:', err);
          return jsonResponse({
            ok: false,
            success: false,
            error: 'STORAGE_ERROR',
            message: `Failed to submit deposit request: ${err.message}`
          }, 500);
        } finally {
          activeDepositTxLocks.delete(trimmedTxid);
        }
      }

      // 2j. GET /api/admin/deposits (secured via ADMIN_SECRET)
      if (pathname === '/api/admin/deposits' && request.method === 'GET') {
        const auth = verifyAdminRequest(request, env);
        if (!auth.ok) {
          return jsonResponse({
            ok: false,
            success: false,
            error: auth.error,
            message: auth.message
          }, auth.status);
        }

        try {
          await processMatureDeposits(env);
          const statusFilter = (url.searchParams.get('status') || '').trim();
          let list = await getGlobalDeposits(env);
          if (statusFilter) {
            if (!ALLOWED_DEPOSIT_STATUSES.includes(statusFilter)) {
              return jsonResponse({
                ok: false,
                success: false,
                error: 'INVALID_STATUS',
                message: `Status must be one of: ${ALLOWED_DEPOSIT_STATUSES.join(', ')}.`
              }, 400);
            }
            list = list.filter(d => d.status === statusFilter);
          }
          return jsonResponse({
            ok: true,
            success: true,
            count: list.length,
            depositAddress: SHARED_DEPOSIT_ADDRESS,
            serverTime: Date.now(),
            deposits: list
          }, 200);
        } catch (err) {
          return jsonResponse({
            ok: false,
            success: false,
            error: 'STORAGE_ERROR',
            message: `Failed to load admin deposits: ${err.message}`
          }, 500);
        }
      }

      // 2k. POST /api/admin/deposits/approve (secured via ADMIN_SECRET + BSC On-Chain Verification)
      if (pathname === '/api/admin/deposits/approve' && request.method === 'POST') {
        const auth = verifyAdminRequest(request, env);
        if (!auth.ok) {
          return jsonResponse({
            ok: false,
            success: false,
            error: auth.error,
            message: auth.message
          }, auth.status);
        }

        const body = await request.json().catch(() => ({}));
        const { depositId, adminNote } = body;
        const cleanDepositId = String(depositId || '').trim();
        if (!cleanDepositId) {
          return jsonResponse({
            ok: false,
            success: false,
            error: 'MISSING_DEPOSIT_ID',
            message: 'depositId is required.'
          }, 400);
        }

        if (activeAdminDepositLocks.has(cleanDepositId)) {
          return jsonResponse({
            ok: false,
            success: false,
            error: 'APPROVAL_IN_PROGRESS',
            message: 'This deposit is currently being processed.'
          }, 429);
        }

        activeAdminDepositLocks.add(cleanDepositId);
        try {
          const kv = getKV(env);
          if (!kv) {
            throw new Error('KV_NOT_BOUND: Cloudflare KV binding ZENIVORA_KV is unavailable.');
          }

          let record = null;
          const directRaw = await kv.get(`zenivora:deposit:${cleanDepositId}`);
          if (directRaw) {
            record = typeof directRaw === 'string' ? JSON.parse(directRaw) : directRaw;
          } else {
            const allDeposits = await getGlobalDeposits(env);
            record = allDeposits.find(d => d.id === cleanDepositId) || null;
          }

          if (!record) {
            return jsonResponse({
              ok: false,
              success: false,
              error: 'DEPOSIT_NOT_FOUND',
              message: 'Deposit request not found.'
            }, 404);
          }

          if (record.status !== 'Pending Review' || record.credited) {
            return jsonResponse({
              ok: false,
              success: false,
              error: 'ALREADY_PROCESSED',
              message: `Deposit is already in status ${record.status}.`
            }, 400);
          }

          const creditGuardKey = `zenivora:deposit:credited:${record.txid.toLowerCase()}`;
          const alreadyCredited = await kv.get(creditGuardKey);
          if (alreadyCredited) {
            return jsonResponse({
              ok: false,
              success: false,
              error: 'TXID_ALREADY_CREDITED',
              message: 'This TXID has already been credited.'
            }, 409);
          }

          // Verify transaction directly on BNB Smart Chain before crediting
          const chainCheck = await verifyBscUsdtDepositOnChain(record.txid, record.amount, env);
          if (!chainCheck.ok) {
            return jsonResponse({
              ok: false,
              success: false,
              error: chainCheck.error,
              message: chainCheck.message
            }, chainCheck.status || 400);
          }

          const state = await getUserState(record.userId, env);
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

          await kv.put(creditGuardKey, JSON.stringify({
            depositId: cleanDepositId,
            userId: record.userId,
            amount: chainCheck.verifiedAmount,
            creditedAt: now
          }));
          await saveUserState(record.userId, state, env);
          await saveDepositRecord(updatedRecord, env);

          runInBackground(ctx, sendTelegramNotification({
            eventTitle: 'Deposit Approved (Locked 120h)',
            userId: record.userId,
            amount: updatedRecord.amount,
            txid: updatedRecord.txid,
            status: updatedRecord.status,
            note: updatedRecord.adminNote
          }, env));

          return jsonResponse({
            ok: true,
            success: true,
            deposit: updatedRecord,
            userBalance: state.balance,
            userLockedBalance: state.lockedBalance
          }, 200);
        } catch (err) {
          console.error('[Admin Deposit Approve Error]:', err);
          return jsonResponse({
            ok: false,
            success: false,
            error: 'STORAGE_ERROR',
            message: `Failed to approve deposit: ${err.message}`
          }, 500);
        } finally {
          activeAdminDepositLocks.delete(cleanDepositId);
        }
      }

      // 2l. POST /api/admin/deposits/reject (secured via ADMIN_SECRET)
      if (pathname === '/api/admin/deposits/reject' && request.method === 'POST') {
        const auth = verifyAdminRequest(request, env);
        if (!auth.ok) {
          return jsonResponse({
            ok: false,
            success: false,
            error: auth.error,
            message: auth.message
          }, auth.status);
        }

        const body = await request.json().catch(() => ({}));
        const { depositId, adminNote } = body;
        const cleanDepositId = String(depositId || '').trim();
        if (!cleanDepositId) {
          return jsonResponse({
            ok: false,
            success: false,
            error: 'MISSING_DEPOSIT_ID',
            message: 'depositId is required.'
          }, 400);
        }

        if (activeAdminDepositLocks.has(cleanDepositId)) {
          return jsonResponse({
            ok: false,
            success: false,
            error: 'REJECT_IN_PROGRESS',
            message: 'This deposit is currently being processed.'
          }, 429);
        }

        activeAdminDepositLocks.add(cleanDepositId);
        try {
          const kv = getKV(env);
          if (!kv) {
            throw new Error('KV_NOT_BOUND: Cloudflare KV binding ZENIVORA_KV is unavailable.');
          }

          let record = null;
          const directRaw = await kv.get(`zenivora:deposit:${cleanDepositId}`);
          if (directRaw) {
            record = typeof directRaw === 'string' ? JSON.parse(directRaw) : directRaw;
          } else {
            const allDeposits = await getGlobalDeposits(env);
            record = allDeposits.find(d => d.id === cleanDepositId) || null;
          }

          if (!record) {
            return jsonResponse({
              ok: false,
              success: false,
              error: 'DEPOSIT_NOT_FOUND',
              message: 'Deposit request not found.'
            }, 404);
          }

          if (record.status !== 'Pending Review' || record.credited) {
            return jsonResponse({
              ok: false,
              success: false,
              error: 'ALREADY_PROCESSED',
              message: `Deposit is already in status ${record.status}.`
            }, 400);
          }

          const state = await getUserState(record.userId, env);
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

          await saveUserState(record.userId, state, env);
          await saveDepositRecord(updatedRecord, env);

          runInBackground(ctx, sendTelegramNotification({
            eventTitle: 'Deposit Rejected',
            userId: record.userId,
            amount: updatedRecord.amount,
            txid: updatedRecord.txid,
            status: updatedRecord.status,
            note: updatedRecord.adminNote
          }, env));

          return jsonResponse({
            ok: true,
            success: true,
            deposit: updatedRecord,
            userBalance: state.balance,
            userLockedBalance: state.lockedBalance || 0.00
          }, 200);
        } catch (err) {
          console.error('[Admin Deposit Reject Error]:', err);
          return jsonResponse({
            ok: false,
            success: false,
            error: 'STORAGE_ERROR',
            message: `Failed to reject deposit: ${err.message}`
          }, 500);
        } finally {
          activeAdminDepositLocks.delete(cleanDepositId);
        }
      }

      // 3. POST /api/tasks/verify
      if (pathname === '/api/tasks/verify' && request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const { taskId, task_id, userId } = body;
        const key = taskId || (task_id ? String(task_id) : 'task_channel');

        const taskMap = {
          '1': 'task_channel',
          '2': 'task_group',
          'task_channel': 'task_channel',
          'task_group': 'task_group'
        };
        const targetKey = taskMap[key];
        if (!targetKey) {
          return jsonResponse({
            success: false,
            joined: false,
            error: 'INVALID_TASK',
            message: 'Invalid task identifier.'
          }, 400);
        }

        if (!userId || String(userId).trim() === '' || String(userId).trim() === 'anonymous') {
          return jsonResponse({
            success: false,
            joined: false,
            error: 'INVALID_USER_ID',
            message: 'Valid Telegram user ID is required.'
          }, 400);
        }

        let state;
        try {
          state = await getUserState(userId, env);
        } catch (err) {
          return jsonResponse({
            success: false,
            joined: false,
            error: 'STORAGE_ERROR',
            message: `Failed to load user state: ${err.message}`
          }, 500);
        }

        // If already verified or claimed, return success immediately
        if (state.tasks[targetKey].verified || state.tasks[targetKey].claimed || (Array.isArray(state.claimedTasks) && state.claimedTasks.includes(targetKey))) {
          return jsonResponse({
            success: true,
            joined: true,
            ok: true,
            verified: true,
            claimed: Boolean(state.tasks[targetKey].claimed || state.claimedTasks?.includes(targetKey))
          }, 200);
        }

        const channel = TASK_CHANNELS[targetKey];
        const botToken = env?.TELEGRAM_BOT_TOKEN || env?.BOT_TOKEN;
        const result = await verifyTelegramMembershipWithBot(channel, userId, botToken);

        if (result.status === 'SUCCESS' && result.joined) {
          state.tasks[targetKey].verified = true;
          try {
            await saveUserState(userId, state, env);
          } catch (writeErr) {
            console.error('[Verify write error]:', writeErr);
          }
          return jsonResponse({
            success: true,
            joined: true,
            ok: true,
            verified: true,
            claimed: Boolean(state.tasks[targetKey].claimed)
          }, 200);
        }

        if (result.status === 'NOT_JOINED') {
          return jsonResponse({
            success: false,
            joined: false,
            error: 'NOT_JOINED',
            message: result.message || 'Please join the Telegram channel first.'
          }, 403);
        }

        if (result.status === 'CONFIG_ERROR') {
          return jsonResponse({
            success: false,
            joined: false,
            status: 'CONFIG_ERROR',
            error: 'CONFIG_ERROR',
            message: result.message
          }, 503);
        }

        if (result.status === 'INVALID_USER') {
          return jsonResponse({
            success: false,
            joined: false,
            status: 'INVALID_USER',
            error: 'INVALID_USER',
            message: result.message
          }, 400);
        }

        // TELEGRAM_ERROR / other failure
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
        const body = await request.json().catch(() => ({}));
        const { taskId, task_id, userId } = body;
        const key = taskId || (task_id ? String(task_id) : 'task_channel');

        const taskMap = {
          '1': 'task_channel',
          '2': 'task_group',
          'task_channel': 'task_channel',
          'task_group': 'task_group'
        };
        const targetKey = taskMap[key];
        if (!targetKey) {
          return jsonResponse({
            success: false,
            claimed: false,
            error: 'INVALID_TASK',
            message: 'Invalid task identifier.'
          }, 400);
        }

        if (!userId || String(userId).trim() === '' || String(userId).trim() === 'anonymous') {
          return jsonResponse({
            success: false,
            claimed: false,
            error: 'INVALID_USER_ID',
            message: 'Valid Telegram user ID is required to claim rewards.'
          }, 400);
        }

        let state;
        try {
          state = await getUserState(userId, env);
        } catch (err) {
          console.error('[Claim getUserState error]:', err);
          return jsonResponse({
            success: false,
            claimed: false,
            error: 'STORAGE_ERROR',
            message: `Could not retrieve user state: ${err.message}`
          }, 500);
        }

        // Strict duplicate claim protection: NEVER allow double claim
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

        // Require membership verification before claim
        if (!state.tasks[targetKey].verified) {
          const channel = TASK_CHANNELS[targetKey];
          const botToken = env?.TELEGRAM_BOT_TOKEN || env?.BOT_TOKEN;
          const result = await verifyTelegramMembershipWithBot(channel, userId, botToken);
          if (result.status !== 'SUCCESS' || !result.joined) {
            return jsonResponse({
              success: false,
              claimed: false,
              error: 'NOT_VERIFIED',
              message: 'Please verify Telegram channel membership before claiming reward.'
            }, 400);
          }
          state.tasks[targetKey].verified = true;
        }

        // Atomically prepare reward update
        state.tasks[targetKey].claimed = true;
        state.tasks[targetKey].verified = true;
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

        // The response MUST ONLY say credited after persistent write succeeds!
        try {
          await saveUserState(userId, state, env);
        } catch (writeErr) {
          console.error(`[CRITICAL KV WRITE FAILURE on claim for ${userId}]:`, writeErr);
          return jsonResponse({
            success: false,
            claimed: false,
            error: 'PERSISTENCE_FAILED',
            message: 'Failed to write claim to persistent storage. Reward was not credited.'
          }, 500);
        }

        return jsonResponse({
          success: true,
          claimed: true,
          newBalance: state.balance,
          totalEarned: state.totalEarned,
          tasks: state.tasks,
          claimedTasks: state.claimedTasks
        }, 200);
      }

      // 5. Pass through to assets if on Cloudflare Pages
      if (env?.ASSETS?.fetch) {
        return env.ASSETS.fetch(request);
      }

      // 6. Guaranteed 404 Response for unmatched routes
      return jsonResponse({
        success: false,
        error: 'NOT_FOUND',
        message: 'Endpoint not found'
      }, 404);

    } catch (unhandledError) {
      // 7. Catastrophic catch: ALWAYS returns a Response object!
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
