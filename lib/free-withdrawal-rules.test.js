import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import worker, { ReferralGiftCoordinator } from '../worker.js';
import { createDurableObjectNamespace } from './test-do-helper.js';
import {
  FREE_LIFETIME_WITHDRAWAL_LIMIT,
  countActiveLifetimeWithdrawals,
  countActiveFreeWithdrawals,
  getMilestoneRewardWithdrawalAccounting,
  allocateMilestoneWithdrawal,
  getWithdrawalEligibility
} from './referrals.js';

const TEST_WALLET = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const TEST_BOT_TOKEN = '123456:TEST_FREE_WD_RULES_TOKEN_ABCDEF';
const TEST_ADMIN_SECRET = 'test_free_wd_admin_secret_1234567890';

function createMemoryKV(seed = {}, { readDelayMs = 0, writeDelayMs = 0 } = {}) {
  const store = new Map(Object.entries(seed).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  return {
    store,
    async get(key, type) {
      if (readDelayMs > 0) await sleep(readDelayMs);
      if (!store.has(key)) return null;
      const val = store.get(key);
      if (type === 'json') {
        try { return JSON.parse(val); } catch { return null; }
      }
      return val;
    },
    async put(key, value) {
      if (writeDelayMs > 0) await sleep(writeDelayMs);
      store.set(key, typeof value === 'string' ? value : JSON.stringify(value));
    },
    async delete(key) {
      store.delete(key);
    },
    async list({ prefix = '' } = {}) {
      const keys = Array.from(store.keys()).filter((k) => k.startsWith(prefix)).map((name) => ({ name }));
      return { keys, list_complete: true, cursor: '' };
    }
  };
}

function makeUser(id, overrides = {}) {
  return {
    userId: String(id),
    username: `user_${id}`,
    firstName: `User ${id}`,
    status: 'active',
    balance: 0,
    lockedBalance: 0,
    reservedBalance: 0,
    totalEarned: 0,
    miningEarnings: 0,
    miningPower: 0,
    referralEarnings: 0,
    totalReferrals: 0,
    welcomePackGranted: true,
    createdAt: 1700000000000 + Number(id),
    referralData: { referredBy: null, referrals: [] },
    deposits: [],
    withdrawals: [],
    claimedTasks: [],
    tasks: {},
    rewardHistory: [],
    giftPacksAvailable: 0,
    ...overrides
  };
}

function makeMilestoneRewardEntry(userId, taskId, amount, overrides = {}) {
  return {
    id: `TASK_MILE:${taskId}:${userId}`,
    type: 'task_milestone',
    taskId,
    level: 1,
    requiredCount: taskId === 'task_ref_100' ? 100 : 50,
    verifiedDirectCount: taskId === 'task_ref_100' ? 100 : 50,
    amount,
    claimedAt: 1700000050000,
    ...overrides
  };
}

function makeEnvWithDO(kv, sharedDO = null) {
  const doNs = sharedDO || createDurableObjectNamespace(ReferralGiftCoordinator);
  const env = {
    ZENIVORA_KV: kv,
    REFERRAL_GIFT_DO: doNs,
    TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN,
    ADMIN_SECRET: TEST_ADMIN_SECRET,
    APP_URL: 'https://zenithearn.github.io/zenith-dashboard/'
  };
  doNs.bindEnv(env);
  return env;
}

async function callWorker(env, method, urlPath, body = null, headers = {}) {
  const hdrs = { 'content-type': 'application/json', ...headers };
  if (!hdrs['X-Telegram-Init-Data'] && !hdrs['X-Admin-Secret']) {
    let uid = body?.userId ? String(body.userId) : '';
    if (!uid) {
      const m = urlPath.match(/[?&]userId=([^&]+)/);
      if (m) uid = decodeURIComponent(m[1]);
    }
    if (/^\d+$/.test(uid)) {
      hdrs['X-Telegram-Init-Data'] = signTelegramInitData({
        id: Number(uid),
        username: `user_${uid}`,
        first_name: `User ${uid}`
      });
    }
  }
  const res = await worker.fetch(new Request(`https://example.workers.dev${urlPath}`, {
    method,
    headers: hdrs,
    body: body !== null ? JSON.stringify(body) : undefined
  }), env, { waitUntil() {} });
  const json = await res.json();
  return { status: res.status, json };
}

function signTelegramInitData(user, botToken = TEST_BOT_TOKEN, authDate = Math.floor(Date.now() / 1000)) {
  const params = new URLSearchParams();
  params.set('auth_date', String(authDate));
  params.set('user', JSON.stringify(user));
  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const hash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
  params.set('hash', hash);
  return params.toString();
}

test('Free withdrawal limit constant is 3 and does not reset over time', () => {
  assert.equal(FREE_LIFETIME_WITHDRAWAL_LIMIT, 3);
  const oldTs = Date.now() - 400 * 24 * 60 * 60 * 1000; // > 1 year ago
  const user = makeUser('20001', {
    balance: 2.00,
    totalEarned: 2.00,
    withdrawals: [
      { id: 'W-1', userId: '20001', amount: 0.20, status: 'Paid', createdAt: oldTs },
      { id: 'W-2', userId: '20001', amount: 0.20, status: 'Approved', createdAt: oldTs + 1000 },
      { id: 'W-3', userId: '20001', amount: 0.20, status: 'Pending', createdAt: oldTs + 2000 }
    ]
  });
  const elig = getWithdrawalEligibility(user);
  assert.equal(elig.withdrawalLimit, 3);
  assert.equal(elig.usedLifetimeWithdrawals, 3);
  assert.equal(elig.usedFreeWithdrawals, 3);
  assert.equal(elig.remainingFreeWithdrawals, 0);
  assert.equal(elig.canWithdraw, false);
  assert.equal(elig.reason, 'FREE_WITHDRAWAL_LIMIT_REACHED');
});

test('Worker API: Free-only account succeeds on 1st, 2nd, 3rd withdrawals and rejects 4th without milestone balance', async () => {
  const user = makeUser('20101', { balance: 2.00, totalEarned: 2.00 });
  const kv = createMemoryKV({ 'zenivora:user:20101': user });
  const env = makeEnvWithDO(kv);

  for (let i = 1; i <= 3; i++) {
    const res = await callWorker(env, 'POST', '/api/withdrawals/request', {
      userId: '20101',
      amount: 0.20 + i * 0.01,
      wallet: TEST_WALLET,
      requestId: `free-seq-${i}`
    });
    assert.equal(res.status, 201, `Withdrawal #${i} should succeed`);
    assert.equal(res.json.withdrawal.withdrawalSource, 'free_allowance');
    assert.equal(res.json.withdrawal.consumesFreeWithdrawal, true);
    assert.equal(res.json.usedFreeWithdrawals, i);
    assert.equal(res.json.remainingFreeWithdrawals, 3 - i);
  }

  const fourth = await callWorker(env, 'POST', '/api/withdrawals/request', {
    userId: '20101',
    amount: 0.20,
    wallet: TEST_WALLET,
    requestId: 'free-seq-4'
  });
  assert.equal(fourth.status, 403);
  assert.equal(fourth.json.error, 'FREE_WITHDRAWAL_LIMIT_REACHED');
  assert.equal(fourth.json.usedFreeWithdrawals, 3);
  assert.equal(fourth.json.remainingFreeWithdrawals, 0);
  assert.equal(fourth.json.milestoneRewardWithdrawable, 0);
});

test('Worker API: Milestone rewards ($0.50 and $1.00) withdraw independently without deposit and do not consume the 3 free slots', async () => {
  const uid = '20201';
  const user = makeUser(uid, {
    balance: 1.50,
    totalEarned: 1.50,
    claimedTasks: ['task_ref_50', 'task_ref_100'],
    tasks: {
      task_ref_50: { verified: true, claimed: true, reward: 0.50 },
      task_ref_100: { verified: true, claimed: true, reward: 1.00 }
    },
    rewardHistory: [
      makeMilestoneRewardEntry(uid, 'task_ref_50', 0.50),
      makeMilestoneRewardEntry(uid, 'task_ref_100', 1.00)
    ]
  });
  const kv = createMemoryKV({ [`zenivora:user:${uid}`]: user });
  const env = makeEnvWithDO(kv);

  // Confirm GET /api/withdrawals reports milestone balance and 3 untouched free slots
  const status = await callWorker(env, 'GET', `/api/withdrawals?userId=${uid}`);
  assert.equal(status.status, 200);
  assert.equal(status.json.remainingFreeWithdrawals, 3);
  assert.equal(status.json.milestoneRewardEarned, 1.50);
  assert.equal(status.json.milestoneRewardWithdrawable, 1.50);
  assert.equal(status.json.milestoneRewardBreakdown.task_ref_50, 0.50);
  assert.equal(status.json.milestoneRewardBreakdown.task_ref_100, 1.00);

  // Repeated partial withdrawals spanning both milestones never consume free slots
  const w1 = await callWorker(env, 'POST', '/api/withdrawals/request', { userId: uid, amount: 0.20, wallet: TEST_WALLET, requestId: 'm-1' });
  assert.equal(w1.status, 201);
  assert.equal(w1.json.withdrawal.withdrawalSource, 'referral_milestone');
  assert.equal(w1.json.withdrawal.consumesFreeWithdrawal, false);
  assert.equal(w1.json.withdrawal.milestoneRewardUsed, 0.20);
  assert.deepEqual(w1.json.withdrawal.milestoneRewardAllocations, [{ taskId: 'task_ref_50', amount: 0.20 }]);
  assert.equal(w1.json.usedFreeWithdrawals, 0);
  assert.equal(w1.json.remainingFreeWithdrawals, 3);
  assert.equal(w1.json.milestoneRewardRemaining, 1.30);

  const w2 = await callWorker(env, 'POST', '/api/withdrawals/request', { userId: uid, amount: 0.60, wallet: TEST_WALLET, requestId: 'm-2' });
  assert.equal(w2.status, 201);
  assert.equal(w2.json.withdrawal.withdrawalSource, 'referral_milestone');
  assert.deepEqual(w2.json.withdrawal.milestoneRewardAllocations, [
    { taskId: 'task_ref_50', amount: 0.30 },
    { taskId: 'task_ref_100', amount: 0.30 }
  ]);
  assert.equal(w2.json.usedFreeWithdrawals, 0);
  assert.equal(w2.json.milestoneRewardRemaining, 0.70);

  const w3 = await callWorker(env, 'POST', '/api/withdrawals/request', { userId: uid, amount: 0.70, wallet: TEST_WALLET, requestId: 'm-3' });
  assert.equal(w3.status, 201);
  assert.equal(w3.json.withdrawal.withdrawalSource, 'referral_milestone');
  assert.deepEqual(w3.json.withdrawal.milestoneRewardAllocations, [{ taskId: 'task_ref_100', amount: 0.70 }]);
  assert.equal(w3.json.usedFreeWithdrawals, 0);
  assert.equal(w3.json.remainingFreeWithdrawals, 3);
  assert.equal(w3.json.milestoneRewardRemaining, 0);
  assert.equal(w3.json.balance, 0);

  // Attempting another $0.10 fails with INSUFFICIENT_BALANCE
  const w4 = await callWorker(env, 'POST', '/api/withdrawals/request', { userId: uid, amount: 0.10, wallet: TEST_WALLET, requestId: 'm-4' });
  assert.equal(w4.status, 400);
  assert.equal(w4.json.error, 'INSUFFICIENT_BALANCE');
});

test('Worker API: Milestone rewards stay withdrawable AFTER all 3 free slots are used, while non-milestone funds stay blocked', async () => {
  const uid = '20301';
  const user = makeUser(uid, {
    balance: 2.50, // $1.00 ordinary + $0.50 task_ref_50 + $1.00 task_ref_100
    totalEarned: 2.50,
    withdrawals: [
      { id: 'OLD-1', referenceId: 'OLD-1', userId: uid, amount: 0.20, fee: 0, netAmount: 0.20, wallet: TEST_WALLET, status: 'Paid', createdAt: 1700000010000 },
      { id: 'OLD-2', referenceId: 'OLD-2', userId: uid, amount: 0.20, fee: 0, netAmount: 0.20, wallet: TEST_WALLET, status: 'Approved', createdAt: 1700000020000 },
      { id: 'OLD-3', referenceId: 'OLD-3', userId: uid, amount: 0.20, fee: 0, netAmount: 0.20, wallet: TEST_WALLET, status: 'Pending', createdAt: 1700000030000 }
    ],
    claimedTasks: ['task_ref_50', 'task_ref_100'],
    tasks: {
      task_ref_50: { verified: true, claimed: true, reward: 0.50 },
      task_ref_100: { verified: true, claimed: true, reward: 1.00 }
    },
    rewardHistory: [
      { id: 'FREE-MINING-1', type: 'free_mining', taskId: 'free_mining', amount: 0.40, claimedAt: 1700000001000 },
      { id: 'GIFT-1', type: 'gift_pack', amount: 0.30, claimed: true, claimedAt: 1700000002000 },
      { id: 'REF-COMM-1', type: 'referral_commission', amount: 0.30, claimedAt: 1700000003000 },
      makeMilestoneRewardEntry(uid, 'task_ref_50', 0.50),
      makeMilestoneRewardEntry(uid, 'task_ref_100', 1.00)
    ]
  });
  const kv = createMemoryKV({ [`zenivora:user:${uid}`]: user });
  const env = makeEnvWithDO(kv);

  // Trying to withdraw $1.60 (> $1.50 milestone balance) MUST be rejected even though balance is $2.50!
  const tooBig = await callWorker(env, 'POST', '/api/withdrawals/request', {
    userId: uid,
    amount: 1.60,
    wallet: TEST_WALLET,
    requestId: 'after3-toobig',
    // Forged client fields MUST be ignored
    withdrawalSource: 'referral_milestone',
    consumesFreeWithdrawal: false,
    milestoneRewardUsed: 999
  });
  assert.equal(tooBig.status, 403);
  assert.equal(tooBig.json.error, 'FREE_WITHDRAWAL_LIMIT_REACHED');

  // Withdraw $0.50 (task_ref_50) -> ALLOWED even with 0 free slots remaining
  const m50 = await callWorker(env, 'POST', '/api/withdrawals/request', {
    userId: uid,
    amount: 0.50,
    wallet: TEST_WALLET,
    requestId: 'after3-m50'
  });
  assert.equal(m50.status, 201);
  assert.equal(m50.json.withdrawal.withdrawalSource, 'referral_milestone');
  assert.equal(m50.json.usedFreeWithdrawals, 3);
  assert.equal(m50.json.remainingFreeWithdrawals, 0);
  assert.equal(m50.json.milestoneRewardRemaining, 1.00);

  // Below minimum $0.05 still rejected
  const tiny = await callWorker(env, 'POST', '/api/withdrawals/request', {
    userId: uid,
    amount: 0.05,
    wallet: TEST_WALLET,
    requestId: 'after3-tiny'
  });
  assert.equal(tiny.status, 400);
  assert.equal(tiny.json.error, 'BELOW_MINIMUM');

  // Invalid wallet still rejected
  const badWallet = await callWorker(env, 'POST', '/api/withdrawals/request', {
    userId: uid,
    amount: 0.25,
    wallet: 'not-a-bep20-address',
    requestId: 'after3-badwallet'
  });
  assert.equal(badWallet.status, 400);
  assert.equal(badWallet.json.error, 'INVALID_WALLET');

  // Withdraw $1.00 (task_ref_100) in two steps -> ALLOWED
  const m100a = await callWorker(env, 'POST', '/api/withdrawals/request', { userId: uid, amount: 0.40, wallet: TEST_WALLET, requestId: 'after3-m100a' });
  const m100b = await callWorker(env, 'POST', '/api/withdrawals/request', { userId: uid, amount: 0.60, wallet: TEST_WALLET, requestId: 'after3-m100b' });
  assert.equal(m100a.status, 201);
  assert.equal(m100b.status, 201);
  assert.equal(m100b.json.milestoneRewardRemaining, 0);
  assert.equal(m100b.json.balance, 1.00); // exact ordinary balance remains!

  // Now remaining $1.00 is purely free_mining + gift_pack + referral_commission -> BLOCKED!
  const blockedOrdinary = await callWorker(env, 'POST', '/api/withdrawals/request', {
    userId: uid,
    amount: 0.10,
    wallet: TEST_WALLET,
    requestId: 'after3-ordinary',
    withdrawalSource: 'referral_milestone',
    milestoneRewardUsed: 1.00
  });
  assert.equal(blockedOrdinary.status, 403);
  assert.equal(blockedOrdinary.json.error, 'FREE_WITHDRAWAL_LIMIT_REACHED');
});

test('Strict reward source accounting rejects pending, unclaimed, reversed, revoked, failed, duplicate, oversized, wrong-user, and non-milestone credits', () => {
  const uid = '20401';
  const badUser = makeUser(uid, {
    balance: 100.00,
    totalEarned: 100.00,
    rewardHistory: [
      { id: 'free-1', type: 'free_mining', taskId: 'free_mining', amount: 5.00 },
      { id: 'gift-1', type: 'gift_pack', amount: 5.00, claimed: true },
      { id: 'ref-1', type: 'referral_commission', amount: 5.00 },
      { id: 'task-ch', type: 'task', taskId: 'task_channel', amount: 1.00 },
      makeMilestoneRewardEntry('99999', 'task_ref_50', 0.50), // wrong user
      makeMilestoneRewardEntry(uid, 'task_ref_50', 0.50, { status: 'pending' }),
      makeMilestoneRewardEntry(uid, 'task_ref_50', 0.50, { status: 'unclaimed' }),
      makeMilestoneRewardEntry(uid, 'task_ref_50', 0.50, { status: 'failed' }),
      makeMilestoneRewardEntry(uid, 'task_ref_50', 0.50, { claimed: false }),
      makeMilestoneRewardEntry(uid, 'task_ref_100', 1.00, { reversed: true }),
      makeMilestoneRewardEntry(uid, 'task_ref_100', 1.00) // reversed elsewhere -> must stay 0!
    ]
  });
  const accBad = getMilestoneRewardWithdrawalAccounting(badUser);
  assert.equal(accBad.earnedMilestoneTotal, 0);
  assert.equal(accBad.withdrawableMilestoneBalance, 0);

  // Duplicate + oversized entry capped at canonical $0.50 once
  const dupOversizedUser = makeUser('20402', {
    balance: 10.00,
    rewardHistory: [
      makeMilestoneRewardEntry('20402', 'task_ref_50', 999.00),
      makeMilestoneRewardEntry('20402', 'task_ref_50', 0.50)
    ]
  });
  const accDup = getMilestoneRewardWithdrawalAccounting(dupOversizedUser);
  assert.equal(accDup.earnedByTask.task_ref_50, 0.50);
  assert.equal(accDup.earnedMilestoneTotal, 0.50);
  assert.equal(accDup.withdrawableMilestoneBalance, 0.50);

  // Deposit-locked balance caps withdrawableMilestoneBalance
  const lockedUser = makeUser('20403', {
    balance: 0.20,
    lockedBalance: 3.00,
    rewardHistory: [makeMilestoneRewardEntry('20403', 'task_ref_100', 1.00)]
  });
  const accLocked = getMilestoneRewardWithdrawalAccounting(lockedUser);
  assert.equal(accLocked.remainingMilestoneTotal, 1.00);
  assert.equal(accLocked.withdrawableMilestoneBalance, 0.20);
  assert.equal(allocateMilestoneWithdrawal(accLocked, 0.50).ok, false);
  assert.equal(allocateMilestoneWithdrawal(accLocked, 0.20).ok, true);
});

test('Worker API: Rejected milestone withdrawal releases both balance and milestone reward allowance', async () => {
  const uid = '20501';
  const user = makeUser(uid, {
    balance: 0.50,
    totalEarned: 0.50,
    claimedTasks: ['task_ref_50'],
    tasks: { task_ref_50: { verified: true, claimed: true, reward: 0.50 } },
    rewardHistory: [makeMilestoneRewardEntry(uid, 'task_ref_50', 0.50)]
  });
  const kv = createMemoryKV({ [`zenivora:user:${uid}`]: user });
  const env = makeEnvWithDO(kv);

  const w1 = await callWorker(env, 'POST', '/api/withdrawals/request', {
    userId: uid,
    amount: 0.50,
    wallet: TEST_WALLET,
    requestId: 'rej-m-1'
  });
  assert.equal(w1.status, 201);
  assert.equal(w1.json.milestoneRewardRemaining, 0);
  assert.equal(w1.json.balance, 0);

  // Admin rejects withdrawal -> balance and milestone balance restored!
  const rejRes = await callWorker(env, 'POST', '/api/admin/withdrawals/status', {
    withdrawalId: w1.json.withdrawal.id,
    status: 'Rejected',
    reason: 'Bad destination'
  }, { 'X-Admin-Secret': TEST_ADMIN_SECRET });
  assert.equal(rejRes.status, 200);

  const afterRej = await callWorker(env, 'GET', `/api/withdrawals?userId=${uid}`);
  assert.equal(afterRej.json.balance, 0.50);
  assert.equal(afterRej.json.milestoneRewardRemaining, 0.50);
  assert.equal(afterRej.json.milestoneRewardWithdrawable, 0.50);
  assert.equal(afterRej.json.usedFreeWithdrawals, 0);

  // Retry succeeds cleanly
  const w2 = await callWorker(env, 'POST', '/api/withdrawals/request', {
    userId: uid,
    amount: 0.50,
    wallet: TEST_WALLET,
    requestId: 'rej-m-2'
  });
  assert.equal(w2.status, 201);
  assert.equal(w2.json.withdrawal.withdrawalSource, 'referral_milestone');
  assert.equal(w2.json.milestoneRewardRemaining, 0);
});

test('Worker DO concurrency: Simultaneous milestone withdrawals cannot double-spend and concurrent free withdrawals cannot exceed 3', async () => {
  // 1) Milestone double-spend race across 10 simultaneous requests with KV latency
  {
    const uid = '20601';
    const user = makeUser(uid, {
      balance: 1.50, // $0.50 milestone + $1.00 ordinary
      totalEarned: 1.50,
      withdrawals: [
        { id: 'EX-1', referenceId: 'EX-1', userId: uid, amount: 0.10, fee: 0, netAmount: 0.10, wallet: TEST_WALLET, status: 'Paid', createdAt: 1700000001000 },
        { id: 'EX-2', referenceId: 'EX-2', userId: uid, amount: 0.10, fee: 0, netAmount: 0.10, wallet: TEST_WALLET, status: 'Paid', createdAt: 1700000002000 },
        { id: 'EX-3', referenceId: 'EX-3', userId: uid, amount: 0.10, fee: 0, netAmount: 0.10, wallet: TEST_WALLET, status: 'Paid', createdAt: 1700000003000 }
      ],
      claimedTasks: ['task_ref_50'],
      tasks: { task_ref_50: { verified: true, claimed: true, reward: 0.50 } },
      rewardHistory: [makeMilestoneRewardEntry(uid, 'task_ref_50', 0.50)]
    });
    const kv = createMemoryKV({ [`zenivora:user:${uid}`]: user }, { readDelayMs: 3, writeDelayMs: 3 });
    const env = makeEnvWithDO(kv);

    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        callWorker(env, 'POST', '/api/withdrawals/request', {
          userId: uid,
          amount: 0.30,
          wallet: TEST_WALLET,
          requestId: `race-mile-${i}`
        })
      )
    );
    const created = results.filter((r) => r.status === 201);
    const rejected = results.filter((r) => r.status === 403);
    assert.equal(created.length, 1, 'Exactly one $0.30 withdrawal may succeed out of $0.50 milestone balance');
    assert.equal(rejected.length, 9);
    const finalUser = await kv.get(`zenivora:user:${uid}`, 'json');
    assert.equal(finalUser.balance, 1.20);
    assert.equal(countActiveFreeWithdrawals(finalUser), 3);
  }

  // 2) Free withdrawal race across 10 simultaneous requests -> EXACTLY 3 succeed
  {
    const uid = '20602';
    const user = makeUser(uid, { balance: 5.00, totalEarned: 5.00 });
    const kv = createMemoryKV({ [`zenivora:user:${uid}`]: user }, { readDelayMs: 3, writeDelayMs: 3 });
    const env = makeEnvWithDO(kv);

    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        callWorker(env, 'POST', '/api/withdrawals/request', {
          userId: uid,
          amount: 0.20 + i * 0.01,
          wallet: TEST_WALLET,
          requestId: `race-free-${i}`
        })
      )
    );
    const created = results.filter((r) => r.status === 201);
    const rejected = results.filter((r) => r.status === 403);
    assert.equal(created.length, 3, 'Exactly 3 free withdrawals may succeed');
    assert.equal(rejected.length, 7);
    const finalUser = await kv.get(`zenivora:user:${uid}`, 'json');
    assert.equal(countActiveLifetimeWithdrawals(finalUser), 3);
    assert.equal(countActiveFreeWithdrawals(finalUser), 3);
  }
});

test('Express server.js parity: 3 free withdrawals + independent lifetime milestone reward withdrawals', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zenivora-free-wd-'));
  const dbPath = path.join(tmpDir, 'db.json');
  const uid = '20701';
  const port = 34000 + Math.floor(Math.random() * 5000);
  const seedDb = {
    [`zenivora:user:${uid}`]: makeUser(uid, {
      balance: 2.50,
      totalEarned: 2.50,
      claimedTasks: ['task_ref_50', 'task_ref_100'],
      tasks: {
        task_ref_50: { verified: true, claimed: true, reward: 0.50 },
        task_ref_100: { verified: true, claimed: true, reward: 1.00 }
      },
      rewardHistory: [
        makeMilestoneRewardEntry(uid, 'task_ref_50', 0.50),
        makeMilestoneRewardEntry(uid, 'task_ref_100', 1.00)
      ]
    }),
    'zenivora:withdrawals:index': [],
    'zenivora:deposits:index': []
  };
  fs.writeFileSync(dbPath, JSON.stringify(seedDb, null, 2));

  const proc = spawn('node', ['server.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      ZENIVORA_DB_FILE: dbPath,
      TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN,
      ADMIN_SECRET: TEST_ADMIN_SECRET
    },
    stdio: 'pipe'
  });

  const initData = signTelegramInitData({ id: Number(uid), username: `user_${uid}`, first_name: 'Tester' });
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    let ready = false;
    for (let i = 0; i < 40; i++) {
      try {
        const probe = await fetch(`${baseUrl}/api/withdrawals?userId=${uid}`, {
          headers: { 'X-Telegram-Init-Data': initData }
        });
        if (probe.ok) {
          ready = true;
          break;
        }
      } catch (_) {}
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(ready, true, 'Express server should become ready');

    const postWd = async (amount, requestId) => {
      const res = await fetch(`${baseUrl}/api/withdrawals/request`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'X-Telegram-Init-Data': initData
        },
        body: JSON.stringify({ userId: uid, amount, wallet: TEST_WALLET, requestId })
      });
      return { status: res.status, json: await res.json() };
    };

    // 1) Withdraw $0.50 + $1.00 milestone rewards -> 0 free slots consumed!
    const m1 = await postWd(0.50, 'exp-m1');
    assert.equal(m1.status, 201, `Express m1 failed: ${JSON.stringify(m1.json)}`);
    assert.equal(m1.json.withdrawal.withdrawalSource, 'referral_milestone');
    assert.equal(m1.json.usedFreeWithdrawals, 0);
    assert.equal(m1.json.remainingFreeWithdrawals, 3);

    const m2 = await postWd(1.00, 'exp-m2');
    assert.equal(m2.status, 201);
    assert.equal(m2.json.withdrawal.withdrawalSource, 'referral_milestone');
    assert.equal(m2.json.usedFreeWithdrawals, 0);
    assert.equal(m2.json.milestoneRewardRemaining, 0);

    // 2) Now remaining $1.00 is ordinary funds -> exactly 3 free withdrawals allowed, 4th rejected!
    for (let i = 1; i <= 3; i++) {
      const f = await postWd(0.20 + i * 0.01, `exp-f-${i}`);
      assert.equal(f.status, 201, `Express free #${i} should succeed`);
      assert.equal(f.json.withdrawal.withdrawalSource, 'free_allowance');
      assert.equal(f.json.usedFreeWithdrawals, i);
      assert.equal(f.json.remainingFreeWithdrawals, 3 - i);
    }

    const f4 = await postWd(0.20, 'exp-f-4');
    assert.equal(f4.status, 403);
    assert.equal(f4.json.error, 'FREE_WITHDRAWAL_LIMIT_REACHED');
    assert.equal(f4.json.balance, undefined);
  } finally {
    proc.kill('SIGTERM');
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
