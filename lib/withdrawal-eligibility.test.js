import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import worker, { ReferralGiftCoordinator } from '../worker.js';
import { createDurableObjectNamespace } from './test-do-helper.js';
import {
  DEFAULT_REFERRAL_RATES,
  MIN_QUALIFYING_DEPOSIT_USDT,
  hasQualifyingDeposit,
  hasDirectReferralQualifyingDeposit,
  countActiveLifetimeWithdrawals,
  getWithdrawalEligibility,
  isFreeCommissionSource,
  creditReferralCommissionsForTransaction
} from './referrals.js';

function createMemoryKV(seed = {}) {
  const store = new Map(Object.entries(seed).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
  return {
    store,
    async get(key, type) {
      if (!store.has(key)) return null;
      const val = store.get(key);
      if (type === 'json') {
        try { return JSON.parse(val); } catch { return null; }
      }
      return val;
    },
    async put(key, value) {
      store.set(key, typeof value === 'string' ? value : JSON.stringify(value));
    },
    async delete(key) {
      store.delete(key);
    },
    async list({ prefix = '' } = {}) {
      const keys = Array.from(store.keys()).filter(k => k.startsWith(prefix)).map(name => ({ name }));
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
    balance: 5.00,
    lockedBalance: 0,
    reservedBalance: 0,
    totalEarned: 5.00,
    miningEarnings: 0,
    miningPower: 0,
    referralEarnings: 0,
    totalReferrals: 0,
    createdAt: 1700000000000 + Number(id),
    referralData: { referredBy: null, referrals: [] },
    deposits: [],
    withdrawals: [],
    claimedTasks: [],
    rewardHistory: [],
    giftPacksAvailable: 0,
    ...overrides
  };
}

function makeEnv(kv) {
  const doNs = createDurableObjectNamespace(ReferralGiftCoordinator);
  const env = {
    ZENIVORA_KV: kv,
    REFERRAL_GIFT_DO: doNs,
    APP_URL: 'https://zenithearn.github.io/zenith-dashboard/'
  };
  doNs.bindEnv(env);
  return env;
}

async function callWorker(env, method, path, body = null) {
  const url = `https://example.workers.dev${path}`;
  const init = {
    method,
    headers: { 'content-type': 'application/json' }
  };
  if (body !== null) {
    init.body = JSON.stringify(body);
  }
  const res = await worker.fetch(new Request(url, init), env, { waitUntil() {} });
  const json = await res.json();
  return { status: res.status, json };
}

test('worker.js and _worker.js are byte-for-byte identical', () => {
  const w1 = fs.readFileSync(new URL('../worker.js', import.meta.url));
  const w2 = fs.readFileSync(new URL('../_worker.js', import.meta.url));
  assert.equal(w1.equals(w2), true);
});

test('hasQualifyingDeposit accepts ONLY credited Locked/Completed deposits >= $3 USDT', () => {
  assert.equal(MIN_QUALIFYING_DEPOSIT_USDT, 3);
  assert.equal(hasQualifyingDeposit(makeUser('10')), false);

  // Pending, Rejected, Failed, uncredited, or < $3 deposits NEVER qualify
  const nonQualifying = [
    { id: 'd1', amount: 10, verifiedAmount: 10, status: 'Pending Review', credited: false },
    { id: 'd2', amount: 10, verifiedAmount: 10, status: 'Pending Review', credited: true },
    { id: 'd3', amount: 10, verifiedAmount: 10, status: 'Rejected', credited: true },
    { id: 'd4', amount: 10, verifiedAmount: 10, status: 'Failed', credited: true },
    { id: 'd5', amount: 10, verifiedAmount: 10, status: 'Locked (120h)', credited: false },
    { id: 'd6', amount: 2.99, verifiedAmount: 2.99, status: 'Locked (120h)', credited: true },
    { id: 'd7', amount: 5, verifiedAmount: 2.50, status: 'Completed', credited: true }
  ];
  for (const dep of nonQualifying) {
    assert.equal(hasQualifyingDeposit(makeUser('10', { deposits: [dep] })), false, `Should reject ${dep.id}`);
  }

  // Exact $3.00 credited Locked (120h) or Completed DOES qualify
  assert.equal(hasQualifyingDeposit(makeUser('10', {
    deposits: [{ id: 'ok1', amount: 3, verifiedAmount: 3, status: 'Locked (120h)', credited: true }]
  })), true);
  assert.equal(hasQualifyingDeposit(makeUser('10', {
    deposits: [{ id: 'ok2', amount: 15, verifiedAmount: 15, status: 'Completed', credited: true }]
  })), true);
});

test('countActiveLifetimeWithdrawals & getWithdrawalEligibility respect statuses and stale global index entries', () => {
  const user = makeUser('200', {
    withdrawals: [
      { id: 'W-REJ', userId: '200', status: 'Rejected', amount: 0.50 }
    ]
  });
  // Canonical Rejected status in state.withdrawals must win over a stale Pending entry in global index
  const staleGlobal = [{ id: 'W-REJ', userId: '200', status: 'Pending', amount: 0.50 }];
  assert.equal(countActiveLifetimeWithdrawals(user, staleGlobal), 0);
  assert.equal(getWithdrawalEligibility(user, staleGlobal).canWithdraw, true);

  // Global-only withdrawals for this user (missing in state.withdrawals) still block free 4th withdrawal
  const missingLocalGlobal = [
    { id: 'W-PAID-GLOBAL-1', userId: '200', status: 'Paid', amount: 0.50 },
    { id: 'W-PAID-GLOBAL-2', userId: '200', status: 'Approved', amount: 0.50 },
    { id: 'W-PAID-GLOBAL-3', userId: '200', status: 'Pending', amount: 0.50 }
  ];
  const eligBlocked = getWithdrawalEligibility(user, missingLocalGlobal);
  assert.equal(eligBlocked.canWithdraw, false);
  assert.equal(eligBlocked.usedLifetimeWithdrawals, 3);
  assert.equal(eligBlocked.remainingFreeWithdrawals, 0);
  assert.equal(eligBlocked.withdrawalLimit, 3);
  assert.equal(eligBlocked.reason, 'FREE_WITHDRAWAL_LIMIT_REACHED');

  // Adding a qualifying >= $3 deposit unlocks unlimited withdrawals
  const deposited = makeUser('200', {
    withdrawals: [{ id: 'W-1', userId: '200', status: 'Paid', amount: 0.50 }],
    deposits: [{ id: 'D-1', amount: 3, verifiedAmount: 3, status: 'Locked (120h)', credited: true }]
  });
  const eligUnlimited = getWithdrawalEligibility(deposited);
  assert.equal(eligUnlimited.canWithdraw, true);
  assert.equal(eligUnlimited.hasQualifiedDeposit, true);
  assert.equal(eligUnlimited.withdrawalLimit, null);
  assert.equal(eligUnlimited.remainingFreeWithdrawals, null);
});

test('isFreeCommissionSource blocks free-package, free-mining, gift, task, and legacy mixed MINING- IDs', () => {
  assert.equal(isFreeCommissionSource('MINING-123-999', ''), true);
  assert.equal(isFreeCommissionSource('MINING-123-999', 'free_mining'), true);
  assert.equal(isFreeCommissionSource('ANY-TX', 'free_package'), true);
  assert.equal(isFreeCommissionSource('FREE-123', ''), true);
  assert.equal(isFreeCommissionSource('GIFT-123', ''), true);
  assert.equal(isFreeCommissionSource('TASK-123', ''), true);
  assert.equal(isFreeCommissionSource('MINING-DEP-123-999', 'free_mining'), true);

  // Explicit deposit & deposit_mining sources are allowed (still gated on hasQualifyingDeposit!)
  assert.equal(isFreeCommissionSource('DEP-12345', 'deposit'), false);
  assert.equal(isFreeCommissionSource('MINING-DEP-123-999', 'deposit_mining'), false);
});

test('Worker API: Free user gets exactly 3 lifetime withdrawals; 4th blocked across Pending/Approved/Paid; idempotent replay works', async () => {
  const wallet = '0x1111111111111111111111111111111111111111';
  const freeUser = makeUser('5001', { balance: 3.00, totalEarned: 3.00 });
  const kv = createMemoryKV({ 'zenivora:user:5001': freeUser });
  const env = makeEnv(kv);

  // Before withdrawal: eligible for 3 free withdrawals
  const getBefore = await callWorker(env, 'GET', '/api/withdrawals?userId=5001');
  assert.equal(getBefore.status, 200);
  assert.equal(getBefore.json.hasQualifiedDeposit, false);
  assert.equal(getBefore.json.withdrawalLimit, 3);
  assert.equal(getBefore.json.usedLifetimeWithdrawals, 0);
  assert.equal(getBefore.json.remainingFreeWithdrawals, 3);
  assert.equal(getBefore.json.canWithdraw, true);

  // 1st, 2nd, 3rd free withdrawals succeed
  const first = await callWorker(env, 'POST', '/api/withdrawals/request', {
    userId: '5001',
    amount: 0.50,
    wallet,
    requestId: 'req-free-1'
  });
  assert.equal(first.status, 201);
  assert.equal(first.json.ok, true);
  assert.equal(first.json.withdrawalLimit, 3);
  assert.equal(first.json.usedLifetimeWithdrawals, 1);
  assert.equal(first.json.remainingFreeWithdrawals, 2);
  assert.equal(first.json.canWithdraw, true);

  // Replaying same requestId returns idempotent duplicate (200) instead of consuming slot 2
  const replay = await callWorker(env, 'POST', '/api/withdrawals/request', {
    userId: '5001',
    amount: 0.50,
    wallet,
    requestId: 'req-free-1'
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.json.duplicate, true);

  const second = await callWorker(env, 'POST', '/api/withdrawals/request', {
    userId: '5001',
    amount: 0.25,
    wallet,
    requestId: 'req-free-2'
  });
  assert.equal(second.status, 201);
  assert.equal(second.json.usedLifetimeWithdrawals, 2);
  assert.equal(second.json.remainingFreeWithdrawals, 1);
  assert.equal(second.json.canWithdraw, true);

  const third = await callWorker(env, 'POST', '/api/withdrawals/request', {
    userId: '5001',
    amount: 0.35,
    wallet,
    requestId: 'req-free-3'
  });
  assert.equal(third.status, 201);
  assert.equal(third.json.usedLifetimeWithdrawals, 3);
  assert.equal(third.json.remainingFreeWithdrawals, 0);
  assert.equal(third.json.canWithdraw, false);

  // 4th withdrawal while all 3 are Pending -> BLOCKED (403)
  const fourthPending = await callWorker(env, 'POST', '/api/withdrawals/request', {
    userId: '5001',
    amount: 0.25,
    wallet,
    requestId: 'req-free-4-pending'
  });
  assert.equal(fourthPending.status, 403);
  assert.equal(fourthPending.json.error, 'FREE_WITHDRAWAL_LIMIT_REACHED');
  assert.equal(fourthPending.json.canWithdraw, false);

  // 4th withdrawal after Approved -> BLOCKED (403)
  const stored = await kv.get('zenivora:user:5001', 'json');
  stored.withdrawals[0].status = 'Approved';
  stored.withdrawals[1].status = 'Approved';
  stored.withdrawals[2].status = 'Approved';
  await kv.put('zenivora:user:5001', stored);
  const fourthApproved = await callWorker(env, 'POST', '/api/withdrawals/request', {
    userId: '5001',
    amount: 0.25,
    wallet,
    requestId: 'req-free-4-approved'
  });
  assert.equal(fourthApproved.status, 403);
  assert.equal(fourthApproved.json.error, 'FREE_WITHDRAWAL_LIMIT_REACHED');

  // 4th withdrawal after Paid -> BLOCKED (403)
  stored.withdrawals[0].status = 'Paid';
  stored.withdrawals[1].status = 'Paid';
  stored.withdrawals[2].status = 'Paid';
  await kv.put('zenivora:user:5001', stored);
  const fourthPaid = await callWorker(env, 'POST', '/api/withdrawals/request', {
    userId: '5001',
    amount: 0.25,
    wallet,
    requestId: 'req-free-4-paid'
  });
  assert.equal(fourthPaid.status, 403);
  assert.equal(fourthPaid.json.error, 'FREE_WITHDRAWAL_LIMIT_REACHED');

  // Ensure balance was NOT touched by blocked requests (3.00 - 0.50 - 0.25 - 0.35 = 1.90)
  const afterBlocked = await kv.get('zenivora:user:5001', 'json');
  assert.equal(afterBlocked.balance, 1.90);
  assert.equal(afterBlocked.withdrawals.length, 3);

  // Pending, Rejected, or < $3 deposits MUST NOT unlock unlimited withdrawals
  afterBlocked.deposits = [
    { id: 'DEP-PEND', userId: '5001', amount: 10, verifiedAmount: 10, status: 'Pending Review', credited: false, createdAt: Date.now() },
    { id: 'DEP-REJ', userId: '5001', amount: 10, verifiedAmount: 10, status: 'Rejected', credited: false, createdAt: Date.now() },
    { id: 'DEP-SMALL', userId: '5001', amount: 2.99, verifiedAmount: 2.99, status: 'Locked (120h)', credited: true, createdAt: Date.now() }
  ];
  await kv.put('zenivora:user:5001', afterBlocked);
  const stillBlocked = await callWorker(env, 'POST', '/api/withdrawals/request', {
    userId: '5001',
    amount: 0.25,
    wallet,
    requestId: 'req-free-5'
  });
  assert.equal(stillBlocked.status, 403);
  assert.equal(stillBlocked.json.error, 'FREE_WITHDRAWAL_LIMIT_REACHED');

  // Successful $3.00 USDT deposit unlocks UNLIMITED withdrawals (4th & 5th succeed!)
  const now = Date.now();
  afterBlocked.deposits.push({
    id: 'DEP-OK-3',
    userId: '5001',
    amount: 3.00,
    verifiedAmount: 3.00,
    status: 'Locked (120h)',
    credited: true,
    unlocked: false,
    approvedAt: now,
    unlockAt: now + 120 * 60 * 60 * 1000,
    createdAt: now
  });
  afterBlocked.lockedBalance = 3.00;
  await kv.put('zenivora:user:5001', afterBlocked);

  const unlocked4 = await callWorker(env, 'POST', '/api/withdrawals/request', {
    userId: '5001',
    amount: 0.25,
    wallet,
    requestId: 'req-dep-4'
  });
  assert.equal(unlocked4.status, 201);
  assert.equal(unlocked4.json.ok, true);
  assert.equal(unlocked4.json.hasQualifiedDeposit, true);
  assert.equal(unlocked4.json.withdrawalLimit, null);
  assert.equal(unlocked4.json.canWithdraw, true);

  const unlocked5 = await callWorker(env, 'POST', '/api/withdrawals/request', {
    userId: '5001',
    amount: 0.30,
    wallet,
    requestId: 'req-dep-5'
  });
  assert.equal(unlocked5.status, 201);
  assert.equal(unlocked5.json.ok, true);
  assert.equal(unlocked5.json.usedLifetimeWithdrawals, 5);
});

test('Worker API: Rejected withdrawal does not consume the 3 lifetime free withdrawals', async () => {
  const wallet = '0x2222222222222222222222222222222222222222';
  const user = makeUser('5002', {
    balance: 1.00,
    totalEarned: 1.00,
    withdrawals: [
      { id: 'W-OLD-REJ', userId: '5002', amount: 0.50, fee: 0, netAmount: 0.50, wallet, status: 'Rejected', createdAt: 1700000001000, refunded: true }
    ]
  });
  const kv = createMemoryKV({ 'zenivora:user:5002': user });
  const env = makeEnv(kv);

  const retry = await callWorker(env, 'POST', '/api/withdrawals/request', {
    userId: '5002',
    amount: 0.40,
    wallet,
    requestId: 'req-retry-after-reject'
  });
  assert.equal(retry.status, 201);
  assert.equal(retry.json.ok, true);
  assert.equal(retry.json.usedLifetimeWithdrawals, 1);
  assert.equal(retry.json.remainingFreeWithdrawals, 2);
  // Historical rejected record preserved
  assert.equal(retry.json.withdrawals.length, 2);
});

test('Worker API: Free daily mining claim generates ZERO referral commission across all 5 levels', async () => {
  const now = Date.now();
  const l1 = makeUser('8001', { balance: 0, totalEarned: 0, referralEarnings: 0 });
  const l2 = makeUser('8002', { balance: 0, totalEarned: 0, referralEarnings: 0, referralData: { referredBy: '8001', verifiedAt: now - 1000, referrals: [] } });
  const freeChild = makeUser('8003', {
    balance: 0,
    totalEarned: 0,
    lastFreeMiningClaimAt: now - 25 * 60 * 60 * 1000,
    nextFreeMiningClaimAt: now - 1000,
    referralData: { referredBy: '8002', verifiedAt: now - 1000, referrals: [] }
  });
  l1.referralData.referrals = [{ userId: '8002', verifiedAt: now - 1000, packAwarded: true }];
  l2.referralData.referrals = [{ userId: '8003', verifiedAt: now - 1000, packAwarded: true }];

  const kv = createMemoryKV({
    'zenivora:user:8001': l1,
    'zenivora:user:8002': l2,
    'zenivora:user:8003': freeChild
  });
  const env = makeEnv(kv);

  const claim = await callWorker(env, 'POST', '/api/mining/claim', { userId: '8003' });
  assert.equal(claim.status, 200);
  assert.equal(claim.json.claimed, true);
  assert.equal(claim.json.freeClaimed, 0.01);
  assert.equal(claim.json.depositClaimed, 0);

  const l2After = await kv.get('zenivora:user:8002', 'json');
  const l1After = await kv.get('zenivora:user:8001', 'json');
  assert.equal(l2After.referralEarnings, 0);
  assert.equal(l2After.balance, 0);
  assert.equal(l1After.referralEarnings, 0);
  assert.equal(l1After.balance, 0);
});

test('Worker API: Deposited user unified mining claim calculates commission ONLY on depositClaimed (never freeClaimed)', async () => {
  const now = Date.now();
  const l1 = makeUser('8101', { balance: 0, totalEarned: 0, referralEarnings: 0 });
  const depChild = makeUser('8102', {
    balance: 0,
    totalEarned: 0,
    lockedBalance: 100,
    lastFreeMiningClaimAt: now - 25 * 60 * 60 * 1000,
    nextFreeMiningClaimAt: now - 1000,
    deposits: [{
      id: 'DEP-8102-1',
      userId: '8102',
      amount: 100,
      verifiedAmount: 100,
      status: 'Locked (120h)',
      credited: true,
      unlocked: false,
      approvedAt: now - 24 * 60 * 60 * 1000,
      unlockAt: now + 96 * 60 * 60 * 1000,
      createdAt: now - 24 * 60 * 60 * 1000
    }],
    depositMining: {
      active: true,
      principal: 100,
      tierId: 'vip',
      tierName: 'VIP',
      dailyRate: 4.5,
      dailyProfit: 4.5,
      pendingAccrued: 2.00,
      lastAccruedAt: now,
      activatedAt: now - 24 * 60 * 60 * 1000
    },
    referralData: { referredBy: '8101', verifiedAt: now - 5000, mandatoryTasks: { channel: { status: 'verified', joined: true, verified: true, telegramStatus: 'member' }, group: { status: 'verified', joined: true, verified: true, telegramStatus: 'member' } }, referrals: [] }
  });
  l1.referralData.referrals = [{ userId: '8102', verifiedAt: now - 5000, packAwarded: true }];

  const kv = createMemoryKV({
    'zenivora:user:8101': l1,
    'zenivora:user:8102': depChild
  });
  const env = makeEnv(kv);

  const claim = await callWorker(env, 'POST', '/api/mining/claim', { userId: '8102' });
  assert.equal(claim.status, 200);
  assert.equal(claim.json.claimed, true);
  assert.equal(claim.json.freeClaimed, 0.01);
  assert.ok(claim.json.depositClaimed >= 2.00);

  const l1After = await kv.get('zenivora:user:8101', 'json');
  const expectedCommission = Math.round(((claim.json.depositClaimed * 10) / 100 + 1e-12) * 10000) / 10000;
  const wrongWithFreeCommission = Math.round((((claim.json.depositClaimed + claim.json.freeClaimed) * 10) / 100 + 1e-12) * 10000) / 10000;
  assert.equal(l1After.referralEarnings, expectedCommission);
  assert.notEqual(l1After.referralEarnings, wrongWithFreeCommission);
});

test('creditReferralCommissionsForTransaction enforces exact L1..L5 rates (10/3/2/1/1%), deposit gate, and idempotency', () => {
  const now = 1790000000000;
  const ids = ['9000', '9001', '9002', '9003', '9004', '9005', '9006'];
  const usersMap = new Map();
  for (let i = 0; i < ids.length; i++) {
    const parentId = i === 0 ? null : ids[i - 1];
    usersMap.set(ids[i], makeUser(ids[i], {
      balance: 0,
      totalEarned: 0,
      referralEarnings: 0,
      referralData: {
        referredBy: parentId,
        verifiedAt: parentId ? now : null,
        mandatoryTasks: parentId ? { channel: { status: 'verified', joined: true, verified: true, telegramStatus: 'member' }, group: { status: 'verified', joined: true, verified: true, telegramStatus: 'member' } } : undefined,
        referrals: i < ids.length - 1 ? [{ userId: ids[i + 1], verifiedAt: now, packAwarded: true }] : []
      }
    }));
  }

  // 1. Without a successful deposit, NO commission is credited even for a DEP- event
  const noDep = creditReferralCommissionsForTransaction('9006', 100, 'DEP-NO-QUAL', usersMap, { referralRates: DEFAULT_REFERRAL_RATES }, { now, sourceType: 'deposit' });
  assert.equal(noDep.totalCredited, 0);
  assert.equal(noDep.skipped, true);
  assert.equal(noDep.reason, 'SOURCE_USER_NO_QUALIFIED_DEPOSIT');

  // 2. Pending / Rejected / < $3 deposit does NOT unlock commissions
  usersMap.get('9006').deposits = [
    { id: 'd-pend', amount: 50, verifiedAmount: 50, status: 'Pending Review', credited: false },
    { id: 'd-rej', amount: 50, verifiedAmount: 50, status: 'Rejected', credited: true },
    { id: 'd-low', amount: 2.99, verifiedAmount: 2.99, status: 'Locked (120h)', credited: true }
  ];
  const badDep = creditReferralCommissionsForTransaction('9006', 50, 'DEP-BAD-QUAL', usersMap, { referralRates: DEFAULT_REFERRAL_RATES }, { now, sourceType: 'deposit' });
  assert.equal(badDep.totalCredited, 0);
  assert.equal(badDep.reason, 'SOURCE_USER_NO_QUALIFIED_DEPOSIT');

  // 3. Free mining / free package blocked even AFTER a qualifying deposit
  usersMap.get('9006').deposits.push({
    id: 'd-ok', amount: 50, verifiedAmount: 50, status: 'Locked (120h)', credited: true
  });
  const freeBlocked = creditReferralCommissionsForTransaction('9006', 10, 'MINING-9006-1', usersMap, { referralRates: DEFAULT_REFERRAL_RATES }, { now });
  assert.equal(freeBlocked.totalCredited, 0);
  assert.equal(freeBlocked.reason, 'FREE_SOURCE_NOT_COMMISSIONABLE');

  const freePkgBlocked = creditReferralCommissionsForTransaction('9006', 10, 'ANY-FREE', usersMap, { referralRates: DEFAULT_REFERRAL_RATES }, { now, sourceType: 'free_package' });
  assert.equal(freePkgBlocked.totalCredited, 0);
  assert.equal(freePkgBlocked.reason, 'FREE_SOURCE_NOT_COMMISSIONABLE');

  // 4. Below-minimum deposit event (< $3) blocked even if user had an earlier qualifying deposit
  const tinyDepEvent = creditReferralCommissionsForTransaction('9006', 2.50, 'DEP-TINY', usersMap, { referralRates: DEFAULT_REFERRAL_RATES }, { now, sourceType: 'deposit' });
  assert.equal(tinyDepEvent.totalCredited, 0);
  assert.equal(tinyDepEvent.reason, 'DEPOSIT_BELOW_MINIMUM');

  // 5. Qualifying $50 deposit pays exact 5-level rates: L1 10% ($5), L2 3% ($1.50), L3 2% ($1), L4 1% ($0.50), L5 1% ($0.50), L6 $0
  const paid = creditReferralCommissionsForTransaction('9006', 50, 'DEP-OK-50', usersMap, { referralRates: DEFAULT_REFERRAL_RATES }, { now, sourceType: 'deposit' });
  assert.equal(paid.ok, true);
  assert.equal(paid.totalCredited, 8.50);
  assert.equal(usersMap.get('9005').referralEarnings, 5.00);
  assert.equal(usersMap.get('9004').referralEarnings, 1.50);
  assert.equal(usersMap.get('9003').referralEarnings, 1.00);
  assert.equal(usersMap.get('9002').referralEarnings, 0.50);
  assert.equal(usersMap.get('9001').referralEarnings, 0.50);
  assert.equal(usersMap.get('9000').referralEarnings, 0.00);

  // 6. Duplicate replay of DEP-OK-50 credits $0
  const dup = creditReferralCommissionsForTransaction('9006', 50, 'DEP-OK-50', usersMap, { referralRates: DEFAULT_REFERRAL_RATES }, { now: now + 5000, sourceType: 'deposit' });
  assert.equal(dup.totalCredited, 0);
  assert.equal(usersMap.get('9005').referralEarnings, 5.00);
});

test('hasDirectReferralQualifyingDeposit enforces verified direct Level-1 only and rejects L2-L5, spoofed, suspended, unverified, and non-qualifying deposits', () => {
  const now = 1791000000000;
  const root = makeUser('6100', {
    deposits: [],
    referralData: {
      referredBy: null,
      referrals: [
        { userId: '6101', verifiedAt: now, packAwarded: true }
      ]
    }
  });
  const l1NoDeposit = makeUser('6101', {
    deposits: [
      { id: 'd-pend', amount: 25, verifiedAmount: 25, status: 'Pending Review', credited: false },
      { id: 'd-rej', amount: 25, verifiedAmount: 25, status: 'Rejected', credited: true },
      { id: 'd-fail', amount: 25, verifiedAmount: 25, status: 'Failed', credited: true },
      { id: 'd-uncred', amount: 25, verifiedAmount: 25, status: 'Locked (120h)', credited: false },
      { id: 'd-low', amount: 2.99, verifiedAmount: 2.99, status: 'Locked (120h)', credited: true }
    ],
    referralData: {
      referredBy: '6100',
      verifiedAt: now,
      mandatoryTasks: { channel: { status: 'verified', joined: true, verified: true, telegramStatus: 'member' }, group: { status: 'verified', joined: true, verified: true, telegramStatus: 'member' } },
      referrals: [{ userId: '6102', verifiedAt: now, packAwarded: true }]
    }
  });
  // Level 2..5 chain where L2 has a $100 successful deposit
  const l2Big = makeUser('6102', {
    deposits: [{ id: 'd-l2', amount: 100, verifiedAmount: 100, status: 'Completed', credited: true }],
    referralData: { referredBy: '6101', verifiedAt: now, mandatoryTasks: { channel: { status: 'verified', joined: true, verified: true, telegramStatus: 'member' }, group: { status: 'verified', joined: true, verified: true, telegramStatus: 'member' } }, referrals: [{ userId: '6103', verifiedAt: now, packAwarded: true }] }
  });
  const l3Big = makeUser('6103', {
    deposits: [{ id: 'd-l3', amount: 100, verifiedAmount: 100, status: 'Completed', credited: true }],
    referralData: { referredBy: '6102', verifiedAt: now, mandatoryTasks: { channel: { status: 'verified', joined: true, verified: true, telegramStatus: 'member' }, group: { status: 'verified', joined: true, verified: true, telegramStatus: 'member' } }, referrals: [{ userId: '6104', verifiedAt: now, packAwarded: true }] }
  });
  const l4Big = makeUser('6104', {
    deposits: [{ id: 'd-l4', amount: 100, verifiedAmount: 100, status: 'Completed', credited: true }],
    referralData: { referredBy: '6103', verifiedAt: now, mandatoryTasks: { channel: { status: 'verified', joined: true, verified: true, telegramStatus: 'member' }, group: { status: 'verified', joined: true, verified: true, telegramStatus: 'member' } }, referrals: [{ userId: '6105', verifiedAt: now, packAwarded: true }] }
  });
  const l5Big = makeUser('6105', {
    deposits: [{ id: 'd-l5', amount: 100, verifiedAmount: 100, status: 'Completed', credited: true }],
    referralData: { referredBy: '6104', verifiedAt: now, mandatoryTasks: { channel: { status: 'verified', joined: true, verified: true, telegramStatus: 'member' }, group: { status: 'verified', joined: true, verified: true, telegramStatus: 'member' } }, referrals: [] }
  });

  const users = new Map([
    ['6100', root],
    ['6101', l1NoDeposit],
    ['6102', l2Big],
    ['6103', l3Big],
    ['6104', l4Big],
    ['6105', l5Big]
  ]);
  const lookup = (id) => users.get(String(id)) || null;

  // L1 has only non-qualifying deposits and L2..L5 have $100 deposits -> MUST stay locked after 3 free withdrawals!
  assert.equal(hasDirectReferralQualifyingDeposit(root, lookup), false);
  const lockedElig = getWithdrawalEligibility(root, [
    { id: 'W1', userId: '6100', status: 'Paid' },
    { id: 'W2', userId: '6100', status: 'Paid' },
    { id: 'W3', userId: '6100', status: 'Paid' }
  ], 3, { lookupUser: lookup });
  assert.equal(lockedElig.canWithdraw, false);
  assert.equal(lockedElig.withdrawalUnlocked, false);
  assert.equal(lockedElig.withdrawalUnlockSource, null);
  assert.equal(lockedElig.withdrawalLimit, 3);

  // Spoofed/cross-parent/unverified/suspended/self entries with $50 deposits MUST NOT unlock!
  const spoofParent = makeUser('6190', {
    deposits: [],
    referralData: {
      referredBy: null,
      referrals: [
        { userId: '6190', verifiedAt: now, packAwarded: true }, // self
        { userId: '6191', verifiedAt: now, packAwarded: true }, // belongs to another parent
        { userId: '6192', verifiedAt: now, packAwarded: true }, // suspended
        { userId: '6193', verified: false } // unverified
      ]
    }
  });
  users.set('6190', spoofParent);
  users.set('6191', makeUser('6191', {
    deposits: [{ id: 'd-s1', amount: 50, verifiedAmount: 50, status: 'Completed', credited: true }],
    referralData: { referredBy: '9999', verifiedAt: now, referrals: [] }
  }));
  users.set('6192', makeUser('6192', {
    status: 'suspended',
    deposits: [{ id: 'd-s2', amount: 50, verifiedAmount: 50, status: 'Completed', credited: true }],
    referralData: { referredBy: '6190', verifiedAt: now, referrals: [] }
  }));
  users.set('6193', makeUser('6193', {
    deposits: [{ id: 'd-s3', amount: 50, verifiedAmount: 50, status: 'Completed', credited: true }],
    referralData: { referredBy: '6190', verified: false, referrals: [] }
  }));
  assert.equal(hasDirectReferralQualifyingDeposit(spoofParent, lookup), false);

  // Direct L1 completes a qualifying $3.00 credited Locked (120h) deposit -> UNLOCKED!
  l1NoDeposit.deposits.push({ id: 'd-l1-ok', amount: 3.00, verifiedAmount: 3.00, status: 'Locked (120h)', credited: true });
  assert.equal(hasDirectReferralQualifyingDeposit(root, lookup), true);
  const unlockedElig = getWithdrawalEligibility(root, [{ id: 'W1', userId: '6100', status: 'Paid' }], 3, { lookupUser: lookup });
  assert.equal(unlockedElig.hasQualifiedDeposit, false);
  assert.equal(unlockedElig.hasQualifiedDirectReferralDeposit, true);
  assert.equal(unlockedElig.withdrawalUnlocked, true);
  assert.equal(unlockedElig.withdrawalUnlockSource, 'direct_referral_deposit');
  assert.equal(unlockedElig.withdrawalLimit, null);
  assert.equal(unlockedElig.remainingFreeWithdrawals, null);
  assert.equal(unlockedElig.canWithdraw, true);
  assert.equal(unlockedElig.reason, 'UNLIMITED_DIRECT_REFERRAL_DEPOSIT');

  // Personal deposit takes precedence as unlock source when both are present
  root.deposits = [{ id: 'd-self-ok', amount: 5.00, verifiedAmount: 5.00, status: 'Locked (120h)', credited: true }];
  const personalElig = getWithdrawalEligibility(root, [{ id: 'W1', userId: '6100', status: 'Paid' }], 3, { lookupUser: lookup });
  assert.equal(personalElig.hasQualifiedDeposit, true);
  assert.equal(personalElig.withdrawalUnlocked, true);
  assert.equal(personalElig.withdrawalUnlockSource, 'personal_deposit');
  assert.equal(personalElig.canWithdraw, true);
});

test('Worker API: Direct Level-1 $3+ deposit unlocks unlimited withdrawals while L2-L5 deposits keep free user locked', async () => {
  const wallet = '0x3333333333333333333333333333333333333333';
  const now = Date.now();
  const root = makeUser('7100', {
    balance: 3.00,
    totalEarned: 3.00,
    withdrawals: [
      { id: 'W-7100-1', referenceId: 'W-7100-1', userId: '7100', amount: 0.50, fee: 0, netAmount: 0.50, wallet, status: 'Paid', createdAt: now - 60000 },
      { id: 'W-7100-2', referenceId: 'W-7100-2', userId: '7100', amount: 0.20, fee: 0, netAmount: 0.20, wallet, status: 'Paid', createdAt: now - 59000 },
      { id: 'W-7100-3', referenceId: 'W-7100-3', userId: '7100', amount: 0.20, fee: 0, netAmount: 0.20, wallet, status: 'Paid', createdAt: now - 58000 }
    ],
    referralData: {
      referredBy: null,
      referrals: [{ userId: '7101', username: 'secret_l1', verifiedAt: now - 50000, packAwarded: true }]
    }
  });
  const l1 = makeUser('7101', {
    username: 'secret_l1',
    deposits: [{ id: 'DEP-L1-LOW', userId: '7101', amount: 2.99, verifiedAmount: 2.99, status: 'Locked (120h)', credited: true }],
    referralData: {
      referredBy: '7100',
      verifiedAt: now - 50000,
      mandatoryTasks: { channel: { status: 'verified', joined: true, verified: true, telegramStatus: 'member' }, group: { status: 'verified', joined: true, verified: true, telegramStatus: 'member' } },
      referrals: [{ userId: '7102', verifiedAt: now - 40000, packAwarded: true }]
    }
  });
  const l2 = makeUser('7102', {
    deposits: [{ id: 'DEP-L2-BIG', userId: '7102', amount: 50.00, verifiedAmount: 50.00, status: 'Completed', credited: true }],
    referralData: { referredBy: '7101', verifiedAt: now - 40000, mandatoryTasks: { channel: { status: 'verified', joined: true, verified: true, telegramStatus: 'member' }, group: { status: 'verified', joined: true, verified: true, telegramStatus: 'member' } }, referrals: [] }
  });

  const kv = createMemoryKV({
    'zenivora:user:7100': root,
    'zenivora:user:7101': l1,
    'zenivora:user:7102': l2
  });
  const env = makeEnv(kv);

  // L1 only has $2.99 and L2 has $50 -> MUST stay locked at 3 lifetime free withdrawals
  const getLocked = await callWorker(env, 'GET', '/api/withdrawals?userId=7100');
  assert.equal(getLocked.status, 200);
  assert.equal(getLocked.json.hasQualifiedDeposit, false);
  assert.equal(getLocked.json.hasQualifiedDirectReferralDeposit, false);
  assert.equal(getLocked.json.withdrawalUnlocked, false);
  assert.equal(getLocked.json.withdrawalLimit, 3);
  assert.equal(getLocked.json.canWithdraw, false);

  const blocked = await callWorker(env, 'POST', '/api/withdrawals/request', {
    userId: '7100',
    amount: 0.25,
    wallet,
    requestId: 'req-7100-blocked'
  });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.json.error, 'FREE_WITHDRAWAL_LIMIT_REACHED');

  // L1 completes a $3.00 credited Locked (120h) deposit -> UNLOCKED!
  l1.deposits.push({
    id: 'DEP-L1-OK',
    userId: '7101',
    amount: 3.00,
    verifiedAmount: 3.00,
    status: 'Locked (120h)',
    credited: true,
    unlocked: false,
    approvedAt: now,
    unlockAt: now + 120 * 60 * 60 * 1000,
    createdAt: now
  });
  await kv.put('zenivora:user:7101', l1);

  const getUnlocked = await callWorker(env, 'GET', '/api/withdrawals?userId=7100');
  assert.equal(getUnlocked.status, 200);
  assert.equal(getUnlocked.json.hasQualifiedDeposit, false);
  assert.equal(getUnlocked.json.hasQualifiedDirectReferralDeposit, true);
  assert.equal(getUnlocked.json.withdrawalUnlocked, true);
  assert.equal(getUnlocked.json.withdrawalUnlockSource, 'direct_referral_deposit');
  assert.equal(getUnlocked.json.withdrawalLimit, null);
  assert.equal(getUnlocked.json.canWithdraw, true);
  assert.equal(getUnlocked.json.withdrawalEligibilityReason, 'UNLIMITED_DIRECT_REFERRAL_DEPOSIT');
  // Privacy check: do not leak direct referral ID or username or deposit ID
  const rawJson = JSON.stringify(getUnlocked.json);
  assert.equal(rawJson.includes('secret_l1'), false);
  assert.equal(rawJson.includes('DEP-L1-OK'), false);
  assert.equal(rawJson.includes('7101'), false);

  // 2nd and 3rd withdrawals both succeed for the free user unlocked via L1 deposit
  const w2 = await callWorker(env, 'POST', '/api/withdrawals/request', {
    userId: '7100',
    amount: 0.25,
    wallet,
    requestId: 'req-7100-w2'
  });
  assert.equal(w2.status, 201);
  assert.equal(w2.json.ok, true);
  assert.equal(w2.json.withdrawalUnlocked, true);
  assert.equal(w2.json.withdrawalUnlockSource, 'direct_referral_deposit');

  const w3 = await callWorker(env, 'POST', '/api/withdrawals/request', {
    userId: '7100',
    amount: 0.30,
    wallet,
    requestId: 'req-7100-w3'
  });
  assert.equal(w3.status, 201);
  assert.equal(w3.json.ok, true);
  assert.equal(w3.json.usedLifetimeWithdrawals, 5);
});

test('Audit regression: cross-user deposit.userId rejected and orphaned global withdrawal without userId ignored', () => {
  // Deposit belonging to another user inside userState.deposits must NOT unlock withdrawals
  const userWithBorrowedDep = makeUser('9501', {
    deposits: [{
      id: 'DEP-FOREIGN',
      userId: '9999',
      amount: 10,
      verifiedAmount: 10,
      status: 'Locked (120h)',
      credited: true
    }]
  });
  assert.equal(hasQualifyingDeposit(userWithBorrowedDep), false);

  // Legacy deposit without userId inside owned userState.deposits still works
  const userWithLegacyDep = makeUser('9502', {
    deposits: [{
      id: 'DEP-LEGACY',
      amount: 3,
      verifiedAmount: 3,
      status: 'Completed',
      credited: true
    }]
  });
  assert.equal(hasQualifyingDeposit(userWithLegacyDep), true);

  // Orphaned global withdrawal missing userId must NOT block unrelated free users
  const cleanFreeUser = makeUser('9503', { withdrawals: [] });
  const corruptedGlobal = [
    { id: 'WD-ORPHAN', status: 'Paid', amount: 1.00 },
    { id: 'WD-OTHER', userId: '9998', status: 'Paid', amount: 1.00 }
  ];
  assert.equal(countActiveLifetimeWithdrawals(cleanFreeUser, corruptedGlobal), 0);
  assert.equal(getWithdrawalEligibility(cleanFreeUser, corruptedGlobal).canWithdraw, true);
});

test('Audit Scenarios A-L: Complete end-to-end verification across Worker API', async () => {
  const wallet = '0x4444444444444444444444444444444444444444';
  const now = Date.now();

  // Helper to run an isolated Worker withdrawal test with seeded users
  async function runEnv(usersSeed, extraKv = {}) {
    const kvSeed = { ...extraKv };
    for (const u of usersSeed) {
      kvSeed[`zenivora:user:${u.userId}`] = u;
    }
    const kv = createMemoryKV(kvSeed);
    return { env: makeEnv(kv), kv };
  }

  // A: No personal deposit + no L1 deposit = exactly 3 lifetime free withdrawals
  {
    const { env } = await runEnv([makeUser('10100', { balance: 3, totalEarned: 3 })]);
    const w1 = await callWorker(env, 'POST', '/api/withdrawals/request', { userId: '10100', amount: 0.25, wallet, requestId: 'A-1' });
    const w2 = await callWorker(env, 'POST', '/api/withdrawals/request', { userId: '10100', amount: 0.26, wallet, requestId: 'A-2' });
    const w3 = await callWorker(env, 'POST', '/api/withdrawals/request', { userId: '10100', amount: 0.27, wallet, requestId: 'A-3' });
    const w4 = await callWorker(env, 'POST', '/api/withdrawals/request', { userId: '10100', amount: 0.28, wallet, requestId: 'A-4' });
    assert.equal(w1.status, 201);
    assert.equal(w2.status, 201);
    assert.equal(w3.status, 201);
    assert.equal(w4.status, 403);
    assert.equal(w4.json.error, 'FREE_WITHDRAWAL_LIMIT_REACHED');
  }

  // B: Personal successful $3 deposit = unlimited withdrawals
  {
    const { env } = await runEnv([makeUser('10200', {
      balance: 3,
      totalEarned: 3,
      withdrawals: [
        { id: 'B-OLD-1', referenceId: 'B-OLD-1', userId: '10200', amount: 0.25, fee: 0, netAmount: 0.25, wallet, status: 'Paid', createdAt: now - 10000 },
        { id: 'B-OLD-2', referenceId: 'B-OLD-2', userId: '10200', amount: 0.25, fee: 0, netAmount: 0.25, wallet, status: 'Paid', createdAt: now - 9000 },
        { id: 'B-OLD-3', referenceId: 'B-OLD-3', userId: '10200', amount: 0.25, fee: 0, netAmount: 0.25, wallet, status: 'Paid', createdAt: now - 8000 }
      ],
      deposits: [{ id: 'B-DEP', userId: '10200', amount: 3, verifiedAmount: 3, status: 'Locked (120h)', credited: true, createdAt: now - 5000 }]
    })]);
    const w4 = await callWorker(env, 'POST', '/api/withdrawals/request', { userId: '10200', amount: 0.25, wallet, requestId: 'B-4' });
    const w5 = await callWorker(env, 'POST', '/api/withdrawals/request', { userId: '10200', amount: 0.30, wallet, requestId: 'B-5' });
    assert.equal(w4.status, 201);
    assert.equal(w4.json.withdrawalUnlockSource, 'personal_deposit');
    assert.equal(w5.status, 201);
  }

  // C: Direct L1 referral successful $3 deposit = unlimited withdrawals
  {
    const u = makeUser('10300', {
      balance: 3,
      totalEarned: 3,
      withdrawals: [
        { id: 'C-OLD-1', referenceId: 'C-OLD-1', userId: '10300', amount: 0.25, fee: 0, netAmount: 0.25, wallet, status: 'Paid', createdAt: now - 10000 },
        { id: 'C-OLD-2', referenceId: 'C-OLD-2', userId: '10300', amount: 0.25, fee: 0, netAmount: 0.25, wallet, status: 'Paid', createdAt: now - 9000 },
        { id: 'C-OLD-3', referenceId: 'C-OLD-3', userId: '10300', amount: 0.25, fee: 0, netAmount: 0.25, wallet, status: 'Paid', createdAt: now - 8000 }
      ],
      referralData: { referredBy: null, referrals: [{ userId: '10301', verifiedAt: now - 20000, packAwarded: true }] }
    });
    const l1 = makeUser('10301', {
      deposits: [{ id: 'C-DEP', userId: '10301', amount: 3, verifiedAmount: 3, status: 'Locked (120h)', credited: true, createdAt: now - 5000 }],
      referralData: { referredBy: '10300', verifiedAt: now - 20000, mandatoryTasks: { channel: { status: 'verified', joined: true, verified: true, telegramStatus: 'member' }, group: { status: 'verified', joined: true, verified: true, telegramStatus: 'member' } }, referrals: [] }
    });
    const { env } = await runEnv([u, l1]);
    const w4 = await callWorker(env, 'POST', '/api/withdrawals/request', { userId: '10300', amount: 0.25, wallet, requestId: 'C-4' });
    const w5 = await callWorker(env, 'POST', '/api/withdrawals/request', { userId: '10300', amount: 0.30, wallet, requestId: 'C-5' });
    assert.equal(w4.status, 201);
    assert.equal(w4.json.withdrawalUnlockSource, 'direct_referral_deposit');
    assert.equal(w5.status, 201);
  }

  // D & E: L2, L3, L4, L5 successful $3+ deposits = NO unlock
  {
    const root = makeUser('10400', {
      balance: 2,
      totalEarned: 2,
      withdrawals: [
        { id: 'DE-OLD-1', referenceId: 'DE-OLD-1', userId: '10400', amount: 0.25, fee: 0, netAmount: 0.25, wallet, status: 'Paid', createdAt: now - 10000 },
        { id: 'DE-OLD-2', referenceId: 'DE-OLD-2', userId: '10400', amount: 0.25, fee: 0, netAmount: 0.25, wallet, status: 'Paid', createdAt: now - 9000 },
        { id: 'DE-OLD-3', referenceId: 'DE-OLD-3', userId: '10400', amount: 0.25, fee: 0, netAmount: 0.25, wallet, status: 'Paid', createdAt: now - 8000 }
      ],
      referralData: { referredBy: null, referrals: [{ userId: '10401', verifiedAt: now - 20000, packAwarded: true }] }
    });
    const l1 = makeUser('10401', {
      deposits: [],
      referralData: { referredBy: '10400', verifiedAt: now - 20000, referrals: [{ userId: '10402', verifiedAt: now - 19000, packAwarded: true }] }
    });
    const makeDeep = (id, parent, child, amt) => makeUser(id, {
      deposits: [{ id: `D-${id}`, userId: id, amount: amt, verifiedAmount: amt, status: 'Completed', credited: true }],
      referralData: { referredBy: parent, verifiedAt: now - 15000, referrals: child ? [{ userId: child, verifiedAt: now - 14000, packAwarded: true }] : [] }
    });
    const { env } = await runEnv([
      root,
      l1,
      makeDeep('10402', '10401', '10403', 3),
      makeDeep('10403', '10402', '10404', 10),
      makeDeep('10404', '10403', '10405', 50),
      makeDeep('10405', '10404', null, 100)
    ]);
    const w4 = await callWorker(env, 'POST', '/api/withdrawals/request', { userId: '10400', amount: 0.25, wallet, requestId: 'DE-4' });
    assert.equal(w4.status, 403);
    assert.equal(w4.json.error, 'FREE_WITHDRAWAL_LIMIT_REACHED');
  }

  // F, G, H: L1 pending/rejected/failed, below $3, and approved-but-not-credited deposits = NO unlock
  {
    const cases = [
      { label: 'pending', dep: { id: 'F-P', userId: '10501', amount: 10, verifiedAmount: 10, status: 'Pending Review', credited: false } },
      { label: 'rejected', dep: { id: 'F-R', userId: '10501', amount: 10, verifiedAmount: 10, status: 'Rejected', credited: true } },
      { label: 'failed', dep: { id: 'F-F', userId: '10501', amount: 10, verifiedAmount: 10, status: 'Failed', credited: true } },
      { label: 'under_3', dep: { id: 'G-U', userId: '10501', amount: 2.99, verifiedAmount: 2.99, status: 'Locked (120h)', credited: true } },
      { label: 'approved_uncredited', dep: { id: 'H-NC', userId: '10501', amount: 10, verifiedAmount: 10, status: 'Locked (120h)', credited: false } }
    ];
    for (const c of cases) {
      const root = makeUser('10500', {
        balance: 2,
        totalEarned: 2,
        withdrawals: [
          { id: 'FGH-OLD-1', referenceId: 'FGH-OLD-1', userId: '10500', amount: 0.25, fee: 0, netAmount: 0.25, wallet, status: 'Paid', createdAt: now - 10000 },
          { id: 'FGH-OLD-2', referenceId: 'FGH-OLD-2', userId: '10500', amount: 0.25, fee: 0, netAmount: 0.25, wallet, status: 'Paid', createdAt: now - 9000 },
          { id: 'FGH-OLD-3', referenceId: 'FGH-OLD-3', userId: '10500', amount: 0.25, fee: 0, netAmount: 0.25, wallet, status: 'Paid', createdAt: now - 8000 }
        ],
        referralData: { referredBy: null, referrals: [{ userId: '10501', verifiedAt: now - 20000, packAwarded: true }] }
      });
      const l1 = makeUser('10501', {
        deposits: [c.dep],
        referralData: { referredBy: '10500', verifiedAt: now - 20000, referrals: [] }
      });
      const { env } = await runEnv([root, l1]);
      const res = await callWorker(env, 'POST', '/api/withdrawals/request', { userId: '10500', amount: 0.25, wallet, requestId: `FGH-${c.label}` });
      assert.equal(res.status, 403, `Case ${c.label} must not unlock`);
      assert.equal(res.json.error, 'FREE_WITHDRAWAL_LIMIT_REACHED');
    }
  }

  // I: Multiple direct L1 referrals = any one qualifying deposit unlocks
  {
    const root = makeUser('10600', {
      balance: 2,
      totalEarned: 2,
      withdrawals: [
        { id: 'I-OLD-1', referenceId: 'I-OLD-1', userId: '10600', amount: 0.25, fee: 0, netAmount: 0.25, wallet, status: 'Paid', createdAt: now - 10000 },
        { id: 'I-OLD-2', referenceId: 'I-OLD-2', userId: '10600', amount: 0.25, fee: 0, netAmount: 0.25, wallet, status: 'Paid', createdAt: now - 9000 },
        { id: 'I-OLD-3', referenceId: 'I-OLD-3', userId: '10600', amount: 0.25, fee: 0, netAmount: 0.25, wallet, status: 'Paid', createdAt: now - 8000 }
      ],
      referralData: {
        referredBy: null,
        referrals: [
          { userId: '10601', verifiedAt: now - 30000, packAwarded: true },
          { userId: '10602', verifiedAt: now - 29000, packAwarded: true },
          { userId: '10603', verifiedAt: now - 28000, packAwarded: true }
        ]
      }
    });
    const l1a = makeUser('10601', { deposits: [], referralData: { referredBy: '10600', verifiedAt: now - 30000, mandatoryTasks: { channel: { status: 'verified', joined: true, verified: true, telegramStatus: 'member' }, group: { status: 'verified', joined: true, verified: true, telegramStatus: 'member' } }, referrals: [] } });
    const l1b = makeUser('10602', { deposits: [{ id: 'I-P', userId: '10602', amount: 50, status: 'Pending Review', credited: false }], referralData: { referredBy: '10600', verifiedAt: now - 29000, mandatoryTasks: { channel: { status: 'verified', joined: true, verified: true, telegramStatus: 'member' }, group: { status: 'verified', joined: true, verified: true, telegramStatus: 'member' } }, referrals: [] } });
    const l1c = makeUser('10603', { deposits: [{ id: 'I-OK', userId: '10603', amount: 3, verifiedAmount: 3, status: 'Completed', credited: true }], referralData: { referredBy: '10600', verifiedAt: now - 28000, mandatoryTasks: { channel: { status: 'verified', joined: true, verified: true, telegramStatus: 'member' }, group: { status: 'verified', joined: true, verified: true, telegramStatus: 'member' } }, referrals: [] } });
    const { env } = await runEnv([root, l1a, l1b, l1c]);
    const res = await callWorker(env, 'POST', '/api/withdrawals/request', { userId: '10600', amount: 0.25, wallet, requestId: 'I-4' });
    assert.equal(res.status, 201);
    assert.equal(res.json.withdrawalUnlockSource, 'direct_referral_deposit');
  }

  // J: Rejected free withdrawal can be retried
  {
    const root = makeUser('10700', {
      balance: 2,
      totalEarned: 2,
      withdrawals: [{ id: 'J-REJ', referenceId: 'J-REJ', userId: '10700', amount: 0.50, fee: 0, netAmount: 0.50, wallet, status: 'Rejected', refunded: true, createdAt: now - 10000 }]
    });
    const { env } = await runEnv([root]);
    const res = await callWorker(env, 'POST', '/api/withdrawals/request', { userId: '10700', amount: 0.50, wallet, requestId: 'J-RETRY' });
    assert.equal(res.status, 201);
    assert.equal(res.json.usedLifetimeWithdrawals, 1);
  }

  // K: 3 Pending, Approved, or Paid free withdrawals block a 4th free withdrawal
  for (const st of ['Pending', 'Approved', 'Paid']) {
    const root = makeUser('10800', {
      balance: 2,
      totalEarned: 2,
      withdrawals: [
        { id: `K-${st}-1`, referenceId: `K-${st}-1`, userId: '10800', amount: 0.20, fee: 0, netAmount: 0.20, wallet, status: st, createdAt: now - 20000 },
        { id: `K-${st}-2`, referenceId: `K-${st}-2`, userId: '10800', amount: 0.20, fee: 0, netAmount: 0.20, wallet, status: st, createdAt: now - 19000 },
        { id: `K-${st}-3`, referenceId: `K-${st}-3`, userId: '10800', amount: 0.20, fee: 0, netAmount: 0.20, wallet, status: st, createdAt: now - 18000 }
      ]
    });
    const { env } = await runEnv([root]);
    const res = await callWorker(env, 'POST', '/api/withdrawals/request', { userId: '10800', amount: 0.25, wallet, requestId: `K-NEXT-${st}` });
    assert.equal(res.status, 403, `Status ${st} must block 4th free withdrawal`);
    assert.equal(res.json.error, 'FREE_WITHDRAWAL_LIMIT_REACHED');
  }

  // L: Duplicate requestId does not create duplicate withdrawals (including global-only drifted copy)
  {
    const root = makeUser('10900', { balance: 2, totalEarned: 2 });
    const { env, kv } = await runEnv([root]);
    const first = await callWorker(env, 'POST', '/api/withdrawals/request', { userId: '10900', amount: 0.50, wallet, requestId: 'L-DUP-REQ' });
    const second = await callWorker(env, 'POST', '/api/withdrawals/request', { userId: '10900', amount: 0.50, wallet, requestId: 'L-DUP-REQ' });
    assert.equal(first.status, 201);
    assert.equal(second.status, 200);
    assert.equal(second.json.duplicate, true);
    assert.equal(second.json.withdrawal.id, first.json.withdrawal.id);
    const saved = await kv.get('zenivora:user:10900', 'json');
    assert.equal(saved.withdrawals.length, 1);
    assert.equal(saved.balance, 1.50);

    // Even if user state lost the record while global index retains it, requestId replay still returns duplicate!
    saved.withdrawals = [];
    await kv.put('zenivora:user:10900', saved);
    const thirdGlobalDup = await callWorker(env, 'POST', '/api/withdrawals/request', { userId: '10900', amount: 0.50, wallet, requestId: 'L-DUP-REQ' });
    assert.equal(thirdGlobalDup.status, 200);
    assert.equal(thirdGlobalDup.json.duplicate, true);
    assert.equal(thirdGlobalDup.json.withdrawal.id, first.json.withdrawal.id);
  }
});
