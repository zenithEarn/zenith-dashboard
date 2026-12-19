import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import worker from '../worker.js';
import {
  DEFAULT_REFERRAL_RATES,
  MIN_QUALIFYING_DEPOSIT_USDT,
  hasQualifyingDeposit,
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
  return {
    ZENIVORA_KV: kv,
    APP_URL: 'https://zenithearn.github.io/zenith-dashboard/'
  };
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

  // Global-only withdrawal for this user (missing in state.withdrawals) still blocks free second withdrawal
  const missingLocalGlobal = [{ id: 'W-PAID-GLOBAL', userId: '200', status: 'Paid', amount: 0.50 }];
  const eligBlocked = getWithdrawalEligibility(user, missingLocalGlobal);
  assert.equal(eligBlocked.canWithdraw, false);
  assert.equal(eligBlocked.usedLifetimeWithdrawals, 1);
  assert.equal(eligBlocked.remainingFreeWithdrawals, 0);
  assert.equal(eligBlocked.withdrawalLimit, 1);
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

test('Worker API: Free user gets exactly 1 lifetime withdrawal; 2nd blocked across Pending/Approved/Paid; idempotent replay works', async () => {
  const wallet = '0x1111111111111111111111111111111111111111';
  const freeUser = makeUser('5001', { balance: 2.00, totalEarned: 2.00 });
  const kv = createMemoryKV({ 'zenivora:user:5001': freeUser });
  const env = makeEnv(kv);

  // Before withdrawal: eligible for 1 free withdrawal
  const getBefore = await callWorker(env, 'GET', '/api/withdrawals?userId=5001');
  assert.equal(getBefore.status, 200);
  assert.equal(getBefore.json.hasQualifiedDeposit, false);
  assert.equal(getBefore.json.withdrawalLimit, 1);
  assert.equal(getBefore.json.usedLifetimeWithdrawals, 0);
  assert.equal(getBefore.json.remainingFreeWithdrawals, 1);
  assert.equal(getBefore.json.canWithdraw, true);

  // 1st withdrawal succeeds
  const first = await callWorker(env, 'POST', '/api/withdrawals/request', {
    userId: '5001',
    amount: 0.50,
    wallet,
    requestId: 'req-free-1'
  });
  assert.equal(first.status, 201);
  assert.equal(first.json.ok, true);
  assert.equal(first.json.withdrawalLimit, 1);
  assert.equal(first.json.usedLifetimeWithdrawals, 1);
  assert.equal(first.json.remainingFreeWithdrawals, 0);
  assert.equal(first.json.canWithdraw, false);

  // Replaying same requestId returns idempotent duplicate (200) instead of 403
  const replay = await callWorker(env, 'POST', '/api/withdrawals/request', {
    userId: '5001',
    amount: 0.50,
    wallet,
    requestId: 'req-free-1'
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.json.duplicate, true);

  // 2nd withdrawal while 1st is Pending -> BLOCKED (403)
  const secondPending = await callWorker(env, 'POST', '/api/withdrawals/request', {
    userId: '5001',
    amount: 0.25,
    wallet,
    requestId: 'req-free-2'
  });
  assert.equal(secondPending.status, 403);
  assert.equal(secondPending.json.error, 'FREE_WITHDRAWAL_LIMIT_REACHED');
  assert.equal(secondPending.json.canWithdraw, false);

  // 2nd withdrawal after 1st is Approved -> BLOCKED (403)
  const stored = await kv.get('zenivora:user:5001', 'json');
  stored.withdrawals[0].status = 'Approved';
  await kv.put('zenivora:user:5001', stored);
  const secondApproved = await callWorker(env, 'POST', '/api/withdrawals/request', {
    userId: '5001',
    amount: 0.25,
    wallet,
    requestId: 'req-free-3'
  });
  assert.equal(secondApproved.status, 403);
  assert.equal(secondApproved.json.error, 'FREE_WITHDRAWAL_LIMIT_REACHED');

  // 2nd withdrawal after 1st is Paid -> BLOCKED (403)
  stored.withdrawals[0].status = 'Paid';
  await kv.put('zenivora:user:5001', stored);
  const secondPaid = await callWorker(env, 'POST', '/api/withdrawals/request', {
    userId: '5001',
    amount: 0.25,
    wallet,
    requestId: 'req-free-4'
  });
  assert.equal(secondPaid.status, 403);
  assert.equal(secondPaid.json.error, 'FREE_WITHDRAWAL_LIMIT_REACHED');

  // Ensure balance was NOT touched by blocked requests (2.00 - 0.50 = 1.50)
  const afterBlocked = await kv.get('zenivora:user:5001', 'json');
  assert.equal(afterBlocked.balance, 1.50);
  assert.equal(afterBlocked.withdrawals.length, 1);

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

  // Successful $3.00 USDT deposit unlocks UNLIMITED withdrawals (2nd & 3rd succeed!)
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

  const unlocked2 = await callWorker(env, 'POST', '/api/withdrawals/request', {
    userId: '5001',
    amount: 0.25,
    wallet,
    requestId: 'req-dep-2'
  });
  assert.equal(unlocked2.status, 201);
  assert.equal(unlocked2.json.ok, true);
  assert.equal(unlocked2.json.hasQualifiedDeposit, true);
  assert.equal(unlocked2.json.withdrawalLimit, null);
  assert.equal(unlocked2.json.canWithdraw, true);

  const unlocked3 = await callWorker(env, 'POST', '/api/withdrawals/request', {
    userId: '5001',
    amount: 0.30,
    wallet,
    requestId: 'req-dep-3'
  });
  assert.equal(unlocked3.status, 201);
  assert.equal(unlocked3.json.ok, true);
  assert.equal(unlocked3.json.usedLifetimeWithdrawals, 3);
});

test('Worker API: Rejected withdrawal does not consume the 1 lifetime free withdrawal', async () => {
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
  assert.equal(retry.json.remainingFreeWithdrawals, 0);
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
    referralData: { referredBy: '8101', verifiedAt: now - 5000, referrals: [] }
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
