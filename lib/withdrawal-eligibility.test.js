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

test('countActiveLifetimeWithdrawals & getWithdrawalEligibility respect statuses, stale global index entries, and zero free withdrawals', () => {
  const user = makeUser('200', {
    withdrawals: [
      { id: 'W-REJ', userId: '200', status: 'Rejected', amount: 0.50 }
    ]
  });
  const staleGlobal = [{ id: 'W-REJ', userId: '200', status: 'Pending', amount: 0.50 }];
  assert.equal(countActiveLifetimeWithdrawals(user, staleGlobal), 0);
  const eligNoDep = getWithdrawalEligibility(user, staleGlobal);
  assert.equal(eligNoDep.canWithdraw, false);
  assert.equal(eligNoDep.withdrawalLimit, 0);
  assert.equal(eligNoDep.remainingFreeWithdrawals, 0);
  assert.equal(eligNoDep.reason, 'PERSONAL_DEPOSIT_REQUIRED');

  // Adding a qualifying >= $3 personal deposit unlocks unlimited withdrawals
  const deposited = makeUser('200', {
    withdrawals: [{ id: 'W-1', userId: '200', status: 'Paid', amount: 0.50 }],
    deposits: [{ id: 'D-1', amount: 3, verifiedAmount: 3, status: 'Locked (120h)', credited: true }]
  });
  const eligUnlimited = getWithdrawalEligibility(deposited);
  assert.equal(eligUnlimited.canWithdraw, true);
  assert.equal(eligUnlimited.hasQualifiedDeposit, true);
  assert.equal(eligUnlimited.withdrawalLimit, null);
  assert.equal(eligUnlimited.remainingFreeWithdrawals, 0);
  assert.equal(eligUnlimited.reason, 'UNLIMITED_DEPOSITED_USER');
});

test('isFreeCommissionSource blocks free-package, free-mining, gift, task, and legacy mixed MINING- IDs', () => {
  assert.equal(isFreeCommissionSource('MINING-123-999', ''), true);
  assert.equal(isFreeCommissionSource('MINING-123-999', 'free_mining'), true);
  assert.equal(isFreeCommissionSource('ANY-TX', 'free_package'), true);
  assert.equal(isFreeCommissionSource('FREE-123', ''), true);
  assert.equal(isFreeCommissionSource('GIFT-123', ''), true);
  assert.equal(isFreeCommissionSource('TASK-123', ''), true);
  assert.equal(isFreeCommissionSource('MINING-DEP-123-999', 'free_mining'), true);

  assert.equal(isFreeCommissionSource('DEP-12345', 'deposit'), false);
  assert.equal(isFreeCommissionSource('MINING-DEP-123-999', 'deposit_mining'), false);
});

test('Worker API: Free user has 0 free withdrawals; personal >= $3 deposit unlocks unlimited withdrawals with idempotency', async () => {
  const wallet = '0x1111111111111111111111111111111111111111';
  const freeUser = makeUser('5001', { balance: 3.00, totalEarned: 3.00 });
  const kv = createMemoryKV({ 'zenivora:user:5001': freeUser });
  const env = makeEnv(kv);

  const getBefore = await callWorker(env, 'GET', '/api/withdrawals?userId=5001');
  assert.equal(getBefore.status, 200);
  assert.equal(getBefore.json.hasQualifiedDeposit, false);
  assert.equal(getBefore.json.withdrawalLimit, 0);
  assert.equal(getBefore.json.remainingFreeWithdrawals, 0);
  assert.equal(getBefore.json.canWithdraw, false);

  const blocked = await callWorker(env, 'POST', '/api/withdrawals/request', {
    userId: '5001',
    amount: 0.50,
    wallet,
    requestId: 'req-free-1'
  });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.json.error, 'CAMPAIGN_DEPOSIT_REQUIRED');

  // Pending, Rejected, or < $15 deposits MUST NOT unlock withdrawals
  const stored = await kv.get('zenivora:user:5001', 'json');
  const now = Date.now();
  await kv.put('zenivora:config:app', {
    newYearCampaign: {
      enabled: true,
      campaignId: 'ny_2027_deposit_bonus',
      activatedAt: now - 3600000,
      endsAt: now + 71 * 3600000
    }
  });
  stored.deposits = [
    { id: 'DEP-PEND', userId: '5001', amount: 15, verifiedAmount: 15, status: 'Pending Review', credited: false, createdAt: now },
    { id: 'DEP-REJ', userId: '5001', amount: 15, verifiedAmount: 15, status: 'Rejected', credited: false, createdAt: now },
    { id: 'DEP-SMALL', userId: '5001', amount: 3.00, verifiedAmount: 3.00, status: 'Locked (120h)', credited: true, approvedAt: now, createdAt: now }
  ];
  await kv.put('zenivora:user:5001', stored);
  const stillBlocked = await callWorker(env, 'POST', '/api/withdrawals/request', {
    userId: '5001',
    amount: 0.25,
    wallet,
    requestId: 'req-free-2'
  });
  assert.equal(stillBlocked.status, 403);
  assert.equal(stillBlocked.json.error, 'CAMPAIGN_DEPOSIT_REQUIRED');

  // Successful $15.00 USDT campaign deposit unlocks unlimited withdrawals
  stored.deposits.push({
    id: 'DEP-OK-15',
    userId: '5001',
    amount: 15.00,
    verifiedAmount: 15.00,
    status: 'Locked (120h)',
    credited: true,
    unlocked: false,
    approvedAt: now,
    unlockAt: now + 120 * 60 * 60 * 1000,
    createdAt: now
  });
  stored.lockedBalance = 18.00;
  await kv.put('zenivora:user:5001', stored);

  const w1 = await callWorker(env, 'POST', '/api/withdrawals/request', { userId: '5001', amount: 0.50, wallet, requestId: 'req-dep-1' });
  assert.equal(w1.status, 201);
  assert.equal(w1.json.hasQualifiedDeposit, true);
  assert.equal(w1.json.withdrawalUnlockSource, 'ny2027_campaign_deposit');
  assert.equal(w1.json.withdrawalLimit, null);

  const replay = await callWorker(env, 'POST', '/api/withdrawals/request', { userId: '5001', amount: 0.50, wallet, requestId: 'req-dep-1' });
  assert.equal(replay.status, 200);
  assert.equal(replay.json.duplicate, true);

  for (let i = 2; i <= 5; i++) {
    const wi = await callWorker(env, 'POST', '/api/withdrawals/request', { userId: '5001', amount: Number((0.20 + i * 0.01).toFixed(2)), wallet, requestId: `req-dep-${i}` });
    assert.equal(wi.status, 201);
  }
});

test('Worker API: Rejected withdrawal can be retried once user has a personal qualifying deposit', async () => {
  const wallet = '0x2222222222222222222222222222222222222222';
  const now = Date.now();
  const user = makeUser('5002', {
    balance: 1.00,
    totalEarned: 1.00,
    deposits: [{ id: 'DEP-5002', userId: '5002', amount: 15.00, verifiedAmount: 15.00, status: 'Completed', credited: true, approvedAt: now - 5000, createdAt: now - 5000 }],
    withdrawals: [
      { id: 'W-OLD-REJ', userId: '5002', amount: 0.50, fee: 0, netAmount: 0.50, wallet, status: 'Rejected', createdAt: 1700000001000, refunded: true }
    ]
  });
  const kv = createMemoryKV({
    'zenivora:config:app': {
      newYearCampaign: {
        enabled: true,
        campaignId: 'ny_2027_deposit_bonus',
        activatedAt: now - 3600000,
        endsAt: now + 71 * 3600000
      }
    },
    'zenivora:user:5002': user
  });
  const env = makeEnv(kv);

  const retry = await callWorker(env, 'POST', '/api/withdrawals/request', {
    userId: '5002',
    amount: 0.40,
    wallet,
    requestId: 'req-retry-after-reject'
  });
  assert.equal(retry.status, 201);
  assert.equal(retry.json.usedLifetimeWithdrawals, 1);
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

test('creditReferralCommissionsForTransaction enforces exact L1..L5 rates (10/5/3/2/1%), deposit gate, captcha hold, and idempotency', () => {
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

  const noDep = creditReferralCommissionsForTransaction('9006', 100, 'DEP-NO-QUAL', usersMap, { referralRates: DEFAULT_REFERRAL_RATES }, { now, sourceType: 'deposit' });
  assert.equal(noDep.totalCredited, 0);
  assert.equal(noDep.reason, 'SOURCE_USER_NO_QUALIFIED_DEPOSIT');

  usersMap.get('9006').deposits = [
    { id: 'd-pend', amount: 50, verifiedAmount: 50, status: 'Pending Review', credited: false },
    { id: 'd-rej', amount: 50, verifiedAmount: 50, status: 'Rejected', credited: true },
    { id: 'd-low', amount: 2.99, verifiedAmount: 2.99, status: 'Locked (120h)', credited: true }
  ];
  const badDep = creditReferralCommissionsForTransaction('9006', 50, 'DEP-BAD-QUAL', usersMap, { referralRates: DEFAULT_REFERRAL_RATES }, { now, sourceType: 'deposit' });
  assert.equal(badDep.totalCredited, 0);
  assert.equal(badDep.reason, 'SOURCE_USER_NO_QUALIFIED_DEPOSIT');

  usersMap.get('9006').deposits.push({
    id: 'd-ok', amount: 50, verifiedAmount: 50, status: 'Locked (120h)', credited: true
  });
  const freeBlocked = creditReferralCommissionsForTransaction('9006', 10, 'MINING-9006-1', usersMap, { referralRates: DEFAULT_REFERRAL_RATES }, { now });
  assert.equal(freeBlocked.totalCredited, 0);
  assert.equal(freeBlocked.reason, 'FREE_SOURCE_NOT_COMMISSIONABLE');

  const tinyDepEvent = creditReferralCommissionsForTransaction('9006', 2.50, 'DEP-TINY', usersMap, { referralRates: DEFAULT_REFERRAL_RATES }, { now, sourceType: 'deposit' });
  assert.equal(tinyDepEvent.totalCredited, 0);
  assert.equal(tinyDepEvent.reason, 'DEPOSIT_BELOW_MINIMUM');

  // Qualifying $50 deposit pays exact 5-level rates: L1 10% ($5), L2 5% ($2.50), L3 3% ($1.50), L4 2% ($1.00), L5 1% ($0.50), L6 $0
  const paid = creditReferralCommissionsForTransaction('9006', 50, 'DEP-OK-50', usersMap, { referralRates: DEFAULT_REFERRAL_RATES }, { now, sourceType: 'deposit' });
  assert.equal(paid.ok, true);
  assert.equal(paid.totalCredited, 10.50);
  assert.equal(usersMap.get('9005').referralEarnings, 5.00);
  assert.equal(usersMap.get('9004').referralEarnings, 2.50);
  assert.equal(usersMap.get('9003').referralEarnings, 1.50);
  assert.equal(usersMap.get('9002').referralEarnings, 1.00);
  assert.equal(usersMap.get('9001').referralEarnings, 0.50);
  assert.equal(usersMap.get('9000').referralEarnings, 0.00);

  const dup = creditReferralCommissionsForTransaction('9006', 50, 'DEP-OK-50', usersMap, { referralRates: DEFAULT_REFERRAL_RATES }, { now: now + 5000, sourceType: 'deposit' });
  assert.equal(dup.totalCredited, 0);
  assert.equal(usersMap.get('9005').referralEarnings, 5.00);

  // Defense-in-depth: recipient with requiresAdditionalCaptcha=true & captchaVerified!==true holds commission
  usersMap.get('9005').security = { requiresAdditionalCaptcha: true, captchaVerified: false };
  const heldRun = creditReferralCommissionsForTransaction('9006', 50, 'DEP-HOLD-CAPTCHA', usersMap, { referralRates: DEFAULT_REFERRAL_RATES }, { now: now + 6000, sourceType: 'deposit' });
  const heldEntry = heldRun.credits.find(c => c.recipientId === '9005');
  assert.ok(heldEntry);
  assert.equal(heldEntry.amount, 0);
  assert.equal(heldEntry.held, true);
  assert.equal(heldEntry.status, 'on_hold');
  assert.equal(heldEntry.heldAmount, 5);
  assert.equal(usersMap.get('9005').referralEarnings, 5.00);
  assert.ok(heldRun.heldCredits.some(c => c.recipientId === '9005'));
});

test('hasDirectReferralQualifyingDeposit deduplicates mirror entries and excludes risk-held referrals; referral deposit NEVER unlocks withdrawals', () => {
  const now = 1791000000000;
  const root = makeUser('6100', {
    deposits: [],
    referralData: {
      referredBy: null,
      referrals: [
        // Stale verified mirror entry followed by a rejected duplicate for the same child MUST NOT pass
        { userId: '6101', verified: true, status: 'verified', verifiedAt: now },
        { userId: '6101', verified: false, status: 'rejected_risk', rejected: true, verifiedAt: now + 10 }
      ]
    }
  });
  const l1Rejected = makeUser('6101', {
    deposits: [{ id: 'd-l1-ok', amount: 10, verifiedAmount: 10, status: 'Locked (120h)', credited: true }],
    referralData: {
      referredBy: '6100',
      verifiedAt: now,
      status: 'verified',
      mandatoryTasks: { channel: { status: 'verified', joined: true, verified: true, telegramStatus: 'member' }, group: { status: 'verified', joined: true, verified: true, telegramStatus: 'member' } },
      referrals: []
    }
  });
  const users = new Map([['6100', root], ['6101', l1Rejected]]);
  const lookup = (id) => users.get(String(id)) || null;
  assert.equal(hasDirectReferralQualifyingDeposit(root, lookup), false);

  // Even when a direct L1 referral is fully clean and deposited, it MUST NOT unlock root's withdrawals
  root.referralData.referrals = [{ userId: '6101', verified: true, status: 'verified', verifiedAt: now }];
  assert.equal(hasDirectReferralQualifyingDeposit(root, lookup), true);
  const elig = getWithdrawalEligibility(root, [], 3, { lookupUser: lookup });
  assert.equal(elig.hasQualifiedDeposit, false);
  assert.equal(elig.hasQualifiedDirectReferralDeposit, true);
  assert.equal(elig.withdrawalUnlocked, false);
  assert.equal(elig.withdrawalUnlockSource, null);
  assert.equal(elig.withdrawalLimit, 0);
  assert.equal(elig.canWithdraw, false);
  assert.equal(elig.reason, 'PERSONAL_DEPOSIT_REQUIRED');

  // Personal deposit DOES unlock withdrawals
  root.deposits = [{ id: 'd-self-ok', amount: 5.00, verifiedAmount: 5.00, status: 'Locked (120h)', credited: true }];
  const personalElig = getWithdrawalEligibility(root, [], 3, { lookupUser: lookup });
  assert.equal(personalElig.hasQualifiedDeposit, true);
  assert.equal(personalElig.withdrawalUnlocked, true);
  assert.equal(personalElig.withdrawalUnlockSource, 'personal_deposit');
  assert.equal(personalElig.canWithdraw, true);
});

test('Worker API: Direct Level-1 $3+ deposit NEVER unlocks withdrawals for non-depositing referrer', async () => {
  const wallet = '0x3333333333333333333333333333333333333333';
  const now = Date.now();
  const root = makeUser('7100', {
    balance: 3.00,
    totalEarned: 3.00,
    referralData: {
      referredBy: null,
      referrals: [{ userId: '7101', username: 'secret_l1', verifiedAt: now - 50000, packAwarded: true }]
    }
  });
  const l1 = makeUser('7101', {
    username: 'secret_l1',
    deposits: [{ id: 'DEP-L1-OK', userId: '7101', amount: 100.00, verifiedAmount: 100.00, status: 'Completed', credited: true }],
    referralData: {
      referredBy: '7100',
      verifiedAt: now - 50000,
      mandatoryTasks: { channel: { status: 'verified', joined: true, verified: true, telegramStatus: 'member' }, group: { status: 'verified', joined: true, verified: true, telegramStatus: 'member' } },
      referrals: []
    }
  });

  const kv = createMemoryKV({
    'zenivora:user:7100': root,
    'zenivora:user:7101': l1
  });
  const env = makeEnv(kv);

  const getStatus = await callWorker(env, 'GET', '/api/withdrawals?userId=7100');
  assert.equal(getStatus.status, 200);
  assert.equal(getStatus.json.hasQualifiedDeposit, false);
  assert.equal(getStatus.json.withdrawalUnlocked, false);
  assert.equal(getStatus.json.canWithdraw, false);

  const blocked = await callWorker(env, 'POST', '/api/withdrawals/request', {
    userId: '7100',
    amount: 0.25,
    wallet,
    requestId: 'req-7100-blocked'
  });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.json.error, 'CAMPAIGN_DEPOSIT_REQUIRED');
});

test('Audit regression: cross-user deposit.userId rejected and orphaned global withdrawal without userId ignored', () => {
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

  const cleanFreeUser = makeUser('9503', { withdrawals: [] });
  const corruptedGlobal = [
    { id: 'WD-ORPHAN', status: 'Paid', amount: 1.00 },
    { id: 'WD-OTHER', userId: '9998', status: 'Paid', amount: 1.00 }
  ];
  assert.equal(countActiveLifetimeWithdrawals(cleanFreeUser, corruptedGlobal), 0);
  assert.equal(getWithdrawalEligibility(cleanFreeUser, corruptedGlobal).canWithdraw, false);
});

test('Audit Scenarios A-D: End-to-end personal deposit withdrawal rules & duplicate requestId protection', async () => {
  const wallet = '0x4444444444444444444444444444444444444444';
  const now = Date.now();

  async function runEnv(usersSeed, extraKv = {}) {
    const kvSeed = { ...extraKv };
    for (const u of usersSeed) {
      kvSeed[`zenivora:user:${u.userId}`] = u;
    }
    const kv = createMemoryKV(kvSeed);
    return { env: makeEnv(kv), kv };
  }

  // A: No personal deposit = blocked immediately
  {
    const { env } = await runEnv([makeUser('10100', { balance: 3, totalEarned: 3 })]);
    const w1 = await callWorker(env, 'POST', '/api/withdrawals/request', { userId: '10100', amount: 0.25, wallet, requestId: 'A-1' });
    assert.equal(w1.status, 403);
    assert.equal(w1.json.error, 'CAMPAIGN_DEPOSIT_REQUIRED');
  }

  // B: Personal successful $15 campaign deposit = unlimited withdrawals
  const campCfg = {
    newYearCampaign: {
      enabled: true,
      campaignId: 'ny_2027_deposit_bonus',
      activatedAt: now - 3600000,
      endsAt: now + 71 * 3600000
    }
  };
  {
    const { env } = await runEnv([makeUser('10200', {
      balance: 3,
      totalEarned: 3,
      deposits: [{ id: 'B-DEP', userId: '10200', amount: 15, verifiedAmount: 15, status: 'Locked (120h)', credited: true, approvedAt: now - 5000, createdAt: now - 5000 }]
    })], { 'zenivora:config:app': campCfg });
    const w1 = await callWorker(env, 'POST', '/api/withdrawals/request', { userId: '10200', amount: 0.25, wallet, requestId: 'B-1' });
    const w2 = await callWorker(env, 'POST', '/api/withdrawals/request', { userId: '10200', amount: 0.30, wallet, requestId: 'B-2' });
    assert.equal(w1.status, 201);
    assert.equal(w1.json.withdrawalUnlockSource, 'ny2027_campaign_deposit');
    assert.equal(w2.status, 201);
  }

  // C: Duplicate requestId does not create duplicate withdrawals (including global-only drifted copy)
  {
    const root = makeUser('10900', {
      balance: 2,
      totalEarned: 2,
      deposits: [{ id: 'DEP-10900', userId: '10900', amount: 15, verifiedAmount: 15, status: 'Completed', credited: true, approvedAt: now - 5000, createdAt: now - 5000 }]
    });
    const { env, kv } = await runEnv([root], { 'zenivora:config:app': campCfg });
    const first = await callWorker(env, 'POST', '/api/withdrawals/request', { userId: '10900', amount: 0.50, wallet, requestId: 'L-DUP-REQ' });
    const second = await callWorker(env, 'POST', '/api/withdrawals/request', { userId: '10900', amount: 0.50, wallet, requestId: 'L-DUP-REQ' });
    assert.equal(first.status, 201);
    assert.equal(second.status, 200);
    assert.equal(second.json.duplicate, true);
    assert.equal(second.json.withdrawal.id, first.json.withdrawal.id);
    const saved = await kv.get('zenivora:user:10900', 'json');
    assert.equal(saved.withdrawals.length, 1);
    assert.equal(saved.balance, 1.50);

    saved.withdrawals = [];
    await kv.put('zenivora:user:10900', saved);
    const thirdGlobalDup = await callWorker(env, 'POST', '/api/withdrawals/request', { userId: '10900', amount: 0.50, wallet, requestId: 'L-DUP-REQ' });
    assert.equal(thirdGlobalDup.status, 200);
    assert.equal(thirdGlobalDup.json.duplicate, true);
    assert.equal(thirdGlobalDup.json.withdrawal.id, first.json.withdrawal.id);
  }
});
