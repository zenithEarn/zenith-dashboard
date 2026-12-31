import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import worker, { ReferralGiftCoordinator } from '../worker.js';
import { createDurableObjectNamespace } from './test-do-helper.js';
import {
  NY_WITHDRAWAL_MIN_DEPOSIT_USDT,
  POLICY_REFUND_REASON,
  POLICY_REFUND_MIGRATION_ID,
  POLICY_REFUND_MIGRATION_STATUS_KEY,
  NY_WITHDRAWAL_LOCK_MESSAGE,
  NY_WITHDRAWAL_LOCK_CTA,
  hasQualifyingPersonalLegacyDeposit,
  hasQualifyingCampaignDeposit,
  buildPendingWithdrawalRefundPlan,
  applyAtomicPolicyRefundToUserState,
  getWithdrawalEligibility
} from './referrals.js';
import {
  NY_CAMPAIGN_DEFAULT_ID,
  NY_CAMPAIGN_DURATION_MS,
  NY_CAMPAIGN_BONUS_LOCK_MS,
  evaluateBonusForCreditedDeposit,
  syncCampaignBonusMiningState
} from './new-year-campaign.js';
import { DEFAULT_MINING_TIERS, syncDepositMiningState } from './mining.js';
import { calculateUserBalances } from './balances.js';

function createMockKV(initial = {}) {
  const map = new Map(Object.entries(initial).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
  return {
    async get(key, type) {
      if (!map.has(key)) return null;
      const val = map.get(key);
      if (type === 'json') return JSON.parse(val);
      return val;
    },
    async put(key, value) {
      map.set(key, typeof value === 'string' ? value : JSON.stringify(value));
    },
    async delete(key) {
      map.delete(key);
    },
    async list({ prefix = '' } = {}) {
      const keys = [];
      for (const k of map.keys()) {
        if (k.startsWith(prefix)) keys.push({ name: k });
      }
      return { keys, list_complete: true };
    }
  };
}

function makeEnv(kvInitial = {}) {
  const kv = createMockKV(kvInitial);
  const env = {
    ZENIVORA_KV: kv,
    ADMIN_SECRET: 'test-policy-admin-secret',
    BOT_TOKEN: '123456:POLICY_BOT_TOKEN'
  };
  env.REFERRAL_GIFT_DO = createDurableObjectNamespace(ReferralGiftCoordinator, { env });
  return { env, kv };
}

function makeTelegramInitData(userId, botToken = '123456:POLICY_BOT_TOKEN') {
  const authDate = Math.floor(Date.now() / 1000);
  const userJson = JSON.stringify({ id: Number(userId), first_name: 'Policy', username: `p${userId}` });
  const params = new URLSearchParams({ auth_date: String(authDate), user: userJson });
  const dataCheckString = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join('\n');
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const hash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
  params.set('hash', hash);
  return params.toString();
}

const activeCampaign = {
  enabled: true,
  campaignId: NY_CAMPAIGN_DEFAULT_ID,
  activatedAt: Date.now() - 3600 * 1000,
  endsAt: Date.now() - 3600 * 1000 + NY_CAMPAIGN_DURATION_MS
};

const VALID_WALLET = '0x1111111111111111111111111111111111111111';

test('Dry-run planner identifies legacy $3+ users, multiple Pending/Processing withdrawals, duplicates, inconsistencies, and preserves Paid', () => {
  const now = Date.now();
  const users = [
    {
      userId: '1001',
      balance: 2,
      reservedBalance: 15,
      deposits: [{ id: 'D3', amount: 3, verifiedAmount: 3, status: 'Completed', credited: true, approvedAt: activeCampaign.activatedAt - 86400000 }],
      withdrawals: [
        { id: 'WD-1', referenceId: 'WD-1', requestId: 'req-a', userId: '1001', amount: 5, wallet: VALID_WALLET, status: 'Pending', createdAt: now - 5000 },
        { id: 'WD-2', referenceId: 'WD-2', requestId: 'req-a', userId: '1001', amount: 5, wallet: VALID_WALLET, status: 'Processing', createdAt: now - 4000 },
        { id: 'WD-3', referenceId: 'WD-3', requestId: 'req-b', userId: '1001', amount: 5, wallet: VALID_WALLET, status: 'Pending', createdAt: now - 3000 },
        { id: 'WD-PAID', referenceId: 'WD-PAID', userId: '1001', amount: 4, wallet: VALID_WALLET, status: 'Paid', createdAt: now - 90000 }
      ]
    },
    {
      // Non-depositor with pending withdrawal should NOT be included in $3+ policy refund plan
      userId: '1002',
      balance: 0,
      reservedBalance: 2,
      deposits: [],
      withdrawals: [{ id: 'WD-NONDEP', userId: '1002', amount: 2, wallet: VALID_WALLET, status: 'Pending', createdAt: now - 1000 }]
    },
    {
      // User with reservedBalance < pending sum -> flagged as inconsistency
      userId: '1003',
      balance: 1,
      reservedBalance: 3,
      deposits: [{ id: 'D5', amount: 5, verifiedAmount: 5, status: 'Locked (120h)', credited: true, approvedAt: activeCampaign.activatedAt - 10000 }],
      withdrawals: [{ id: 'WD-4', userId: '1003', amount: 6, wallet: VALID_WALLET, status: 'Pending', createdAt: now - 2000 }]
    }
  ];
  const globalWds = [
    { id: 'WD-1', userId: '1001', amount: 5, status: 'Pending' },
    { id: 'WD-2', userId: '1001', amount: 5, status: 'Processing' },
    { id: 'WD-3', userId: '1001', amount: 5, status: 'Paid' }, // mismatch inconsistency
    { id: 'WD-PAID', userId: '1001', amount: 4, status: 'Paid' }
  ];

  const plan = buildPendingWithdrawalRefundPlan(users, globalWds);
  assert.equal(plan.affectedUserCount, 2);
  assert.equal(plan.totalPendingCount, 4);
  assert.equal(plan.totalRefundAmount, 21);
  assert.equal(plan.totalCurrentHeldAmount, 18);
  assert.equal(plan.paidUntouchedCount, 1);
  assert.ok(plan.duplicateRequestCount >= 1);
  assert.ok(plan.inconsistencyCount >= 2);
  assert.equal(plan.usersSummary[0].expectedAvailableBalanceAfter, 17);
  assert.equal(plan.usersSummary[0].reservedMatchesPending, true);
  assert.equal(plan.usersSummary[1].reservedMatchesPending, false);
});

test('Worker DO atomic policy refund: dryRun safety, multiple pending refunds, duplicate prevention, exact ledger reason, and Paid preservation', async () => {
  const uid = '200100';
  const now = Date.now();
  const initialUser = {
    userId: uid,
    balance: 1.5,
    lockedBalance: 3,
    reservedBalance: 12.5,
    totalEarned: 14,
    deposits: [{ id: 'DEP-OLD-3', amount: 3, verifiedAmount: 3, status: 'Locked (120h)', credited: true, approvedAt: activeCampaign.activatedAt - 86400000 }],
    withdrawals: [
      { id: 'WD-P1', referenceId: 'WD-P1', userId: uid, amount: 7.5, fee: 0, netAmount: 7.5, wallet: VALID_WALLET, status: 'Pending', createdAt: now - 5000 },
      { id: 'WD-P2', referenceId: 'WD-P2', userId: uid, amount: 5.0, fee: 0, netAmount: 5.0, wallet: VALID_WALLET, status: 'Processing', createdAt: now - 4000 },
      { id: 'WD-PAID-1', referenceId: 'WD-PAID-1', userId: uid, amount: 3.0, fee: 0, netAmount: 3.0, wallet: VALID_WALLET, status: 'Paid', paidAt: now - 50000, createdAt: now - 60000 },
      { id: 'WD-REJ-1', referenceId: 'WD-REJ-1', userId: uid, amount: 2.0, fee: 0, netAmount: 2.0, wallet: VALID_WALLET, status: 'Rejected', refunded: true, createdAt: now - 70000 }
    ],
    rewardHistory: [{ id: 'RH-ORIG', type: 'free_mining', amount: 0.01, timestamp: now - 90000 }]
  };
  const { env, kv } = makeEnv({
    'zenivora:config:app': {
      maintenanceMode: false,
      minDeposit: 3,
      minWithdrawal: 1,
      withdrawalFee: 0,
      miningEnabled: true,
      miningTiers: DEFAULT_MINING_TIERS,
      newYearCampaign: activeCampaign
    },
    'zenivora:users:index': [uid],
    [`zenivora:user:${uid}`]: initialUser,
    'zenivora:withdrawals:index': initialUser.withdrawals
  });

  // 1. Calling execute without confirmExecute stays in dryRun and mutates NOTHING
  const safeRes = await worker.fetch(new Request('https://worker.test/api/admin/withdrawals/policy-refund/execute', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-secret': env.ADMIN_SECRET },
    body: JSON.stringify({ dryRun: false })
  }), env).then(r => r.json());
  assert.equal(safeRes.dryRun, true);
  assert.equal(safeRes.confirmRequired, true);
  assert.equal(safeRes.totalPendingCount, 2);
  assert.equal(safeRes.totalRefundAmount, 12.5);
  assert.equal((await kv.get(`zenivora:user:${uid}`, 'json')).balance, 1.5);

  // 2. Concurrent confirmed executions refund strictly ONCE (atomic + idempotent)
  const [exec1, exec2] = await Promise.all([
    worker.fetch(new Request('https://worker.test/api/admin/withdrawals/policy-refund/execute', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-secret': env.ADMIN_SECRET },
      body: JSON.stringify({ dryRun: false, confirmExecute: true, userId: uid })
    }), env).then(r => r.json()),
    worker.fetch(new Request('https://worker.test/api/admin/withdrawals/policy-refund/execute', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-secret': env.ADMIN_SECRET },
      body: JSON.stringify({ dryRun: false, confirmExecute: true, userId: uid })
    }), env).then(r => r.json())
  ]);
  assert.equal(exec1.refundedWithdrawals + exec2.refundedWithdrawals, 2);
  assert.equal(exec1.totalRefundedAmount + exec2.totalRefundedAmount, 12.5);

  const after = await kv.get(`zenivora:user:${uid}`, 'json');
  assert.equal(after.balance, 14.0);
  assert.equal(after.reservedBalance, 0);
  assert.equal(after.lockedBalance, 3);
  assert.equal(after.deposits.length, 1);
  assert.equal(after.rewardHistory.filter(h => h.type === 'withdrawal_refund').length, 2);
  assert.equal(after.withdrawalRefunds.length, 2);
  assert.equal(after.withdrawalRefunds[0].reason, POLICY_REFUND_REASON);

  const paidRec = after.withdrawals.find(w => w.id === 'WD-PAID-1');
  const rejRec = after.withdrawals.find(w => w.id === 'WD-REJ-1');
  const p1Rec = after.withdrawals.find(w => w.id === 'WD-P1');
  const p2Rec = after.withdrawals.find(w => w.id === 'WD-P2');
  assert.equal(paidRec.status, 'Paid');
  assert.equal(rejRec.status, 'Rejected');
  assert.equal(p1Rec.status, 'Refunded');
  assert.equal(p1Rec.refundReason, POLICY_REFUND_REASON);
  assert.equal(p2Rec.status, 'Refunded');
  assert.equal(p2Rec.refundReason, POLICY_REFUND_REASON);

  // 3. Re-run produces zero duplicate refunds
  const rerun = await worker.fetch(new Request('https://worker.test/api/admin/withdrawals/policy-refund/execute', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-secret': env.ADMIN_SECRET },
    body: JSON.stringify({ dryRun: false, confirmExecute: true, userId: uid })
  }), env).then(r => r.json());
  assert.equal(rerun.refundedWithdrawals, 0);
  assert.equal(rerun.totalRefundedAmount, 0);
  assert.equal((await kv.get(`zenivora:user:${uid}`, 'json')).balance, 14.0);
});

test('New withdrawal rule: $3 old, pre-campaign $15, referral, admin credits, bonuses, and failed/pending deposits blocked; $15 campaign deposit allowed', async () => {
  const cfg = {
    maintenanceMode: false,
    minDeposit: 3,
    minWithdrawal: 1,
    withdrawalFee: 0,
    miningEnabled: true,
    miningTiers: DEFAULT_MINING_TIERS,
    newYearCampaign: activeCampaign
  };

  // Helper assertions
  const old3 = { userId: '1', deposits: [{ id: 'D1', amount: 3, status: 'Completed', credited: true, approvedAt: activeCampaign.activatedAt - 1000 }] };
  const preCamp15 = { userId: '2', deposits: [{ id: 'D2', amount: 15, status: 'Completed', credited: true, approvedAt: activeCampaign.activatedAt - 1000 }] };
  const pending15 = { userId: '3', deposits: [{ id: 'D3', amount: 15, status: 'Pending Review', credited: false, approvedAt: activeCampaign.activatedAt + 1000 }] };
  const failed15 = { userId: '4', deposits: [{ id: 'D4', amount: 15, status: 'Failed', credited: false, approvedAt: activeCampaign.activatedAt + 1000 }] };
  const refunded15 = { userId: '5', deposits: [{ id: 'D5', amount: 15, status: 'Completed', credited: true, refunded: true, approvedAt: activeCampaign.activatedAt + 1000 }] };
  const adminCredit15 = { userId: '6', balance: 15, deposits: [], balanceAdjustments: [{ id: 'ADJ-15', balanceType: 'main', operation: 'credit', amount: 15 }] };
  const referralOnly15 = { userId: '7', balance: 15, deposits: [], referralEarnings: 15 };
  const bonusOnly15 = { userId: '8', deposits: [{ id: 'NY2027-BONUS-1', amount: 15, source: 'campaign_bonus', status: 'Completed', credited: true, approvedAt: activeCampaign.activatedAt + 1000 }] };
  const valid15 = { userId: '9', balance: 10, deposits: [{ id: 'DEP-15', amount: 15, verifiedAmount: 15, status: 'Locked (120h)', credited: true, approvedAt: activeCampaign.activatedAt + 1000 }] };

  assert.equal(hasQualifyingCampaignDeposit(old3, activeCampaign), false);
  assert.equal(hasQualifyingCampaignDeposit(preCamp15, activeCampaign), false);
  assert.equal(hasQualifyingCampaignDeposit(pending15, activeCampaign), false);
  assert.equal(hasQualifyingCampaignDeposit(failed15, activeCampaign), false);
  assert.equal(hasQualifyingCampaignDeposit(refunded15, activeCampaign), false);
  assert.equal(hasQualifyingCampaignDeposit(adminCredit15, activeCampaign), false);
  assert.equal(hasQualifyingCampaignDeposit(referralOnly15, activeCampaign), false);
  assert.equal(hasQualifyingCampaignDeposit(bonusOnly15, activeCampaign), false);
  assert.equal(hasQualifyingCampaignDeposit(valid15, activeCampaign), true);

  const eligOld = getWithdrawalEligibility(old3, [], NY_WITHDRAWAL_MIN_DEPOSIT_USDT, { newYearCampaign: activeCampaign });
  assert.equal(eligOld.canWithdraw, false);
  assert.equal(eligOld.reason, 'CAMPAIGN_DEPOSIT_REQUIRED');
  assert.equal(eligOld.message, NY_WITHDRAWAL_LOCK_MESSAGE);
  assert.equal(eligOld.ctaLabel, NY_WITHDRAWAL_LOCK_CTA);

  // Worker HTTP enforcement for old $3 user vs qualifying $15 campaign user
  const { env } = makeEnv({
    'zenivora:config:app': cfg,
    'zenivora:users:index': ['3001', '3002'],
    'zenivora:user:3001': { userId: '3001', balance: 10, lockedBalance: 3, deposits: old3.deposits, withdrawals: [] },
    'zenivora:user:3002': { userId: '3002', balance: 10, lockedBalance: 15, deposits: valid15.deposits, withdrawals: [] }
  });

  const resBlocked = await worker.fetch(new Request('https://worker.test/api/withdrawals/request', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': makeTelegramInitData('3001') },
    body: JSON.stringify({ userId: '3001', amount: 2, wallet: VALID_WALLET, requestId: 'req-blocked-3' })
  }), env);
  const blockedData = await resBlocked.json();
  assert.equal(resBlocked.status, 403);
  assert.equal(blockedData.error, 'CAMPAIGN_DEPOSIT_REQUIRED');
  assert.equal(blockedData.message, NY_WITHDRAWAL_LOCK_MESSAGE);
  assert.equal(blockedData.ctaLabel, NY_WITHDRAWAL_LOCK_CTA);
  assert.equal(blockedData.suggestedDepositAmount, 15);

  const resAllowed = await worker.fetch(new Request('https://worker.test/api/withdrawals/request', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': makeTelegramInitData('3002') },
    body: JSON.stringify({ userId: '3002', amount: 2, wallet: VALID_WALLET, requestId: 'req-allowed-15' })
  }), env);
  const allowedData = await resAllowed.json();
  assert.equal(resAllowed.status, 201);
  assert.equal(allowedData.ok, true);
  assert.equal(allowedData.withdrawal.status, 'Pending');
  assert.equal(allowedData.balance, 8);
  assert.equal(allowedData.reservedBalance, 2);
});

test('$15 personal + $15 NY bonus = $30 mining power, ~10 daily estimate at 33.33%, 120h bonus lock, no double-counting', () => {
  const now = activeCampaign.activatedAt + 5000;
  const dep = { id: 'DEP-CAM-15', amount: 15, verifiedAmount: 15, status: 'Locked (120h)', credited: true, approvedAt: now, unlockAt: now + NY_CAMPAIGN_BONUS_LOCK_MS };
  const state = {
    userId: '4001',
    balance: 0,
    lockedBalance: 15,
    deposits: [dep],
    campaignBonuses: [],
    rewardHistory: []
  };
  const cfg = { miningEnabled: true, miningTiers: DEFAULT_MINING_TIERS };

  const evalBonus = evaluateBonusForCreditedDeposit(state, dep, activeCampaign, now, { userId: '4001', miningTiers: DEFAULT_MINING_TIERS });
  assert.equal(evalBonus.eligible, true);
  assert.equal(evalBonus.bonus.amount, 15);
  assert.equal(evalBonus.bonus.nonWithdrawable, true);
  assert.equal(evalBonus.bonus.unlockAt - evalBonus.bonus.grantedAt, NY_CAMPAIGN_BONUS_LOCK_MS);
  state.campaignBonuses.push(evalBonus.bonus);

  // During 120h lock: bonus principal is NOT added to withdrawable or cash totalBalance, and does NOT double-count
  const duringLock = syncDepositMiningState(state, cfg, now + 3600 * 1000, { accrueOnly: true });
  const bonusDuringLock = syncCampaignBonusMiningState(state, cfg, now + 3600 * 1000, { accrueOnly: true });
  assert.equal(calculateUserBalances(state).totalBalance, 15);
  assert.equal(calculateUserBalances(state).withdrawableBalance, 0);
  assert.equal(duringLock.depositMining.activePrincipal, 15);
  assert.equal(bonusDuringLock.lockedBonusBalance, 15);
  assert.equal(bonusDuringLock.activeBonusPrincipal, 0);

  // After 120h lock: $15 personal + $15 bonus = $30 total mining power, 33.33% daily = $9.999 (~$10)
  const afterUnlock = now + NY_CAMPAIGN_BONUS_LOCK_MS + 1000;
  const bonusAfterUnlock = syncCampaignBonusMiningState(state, cfg, afterUnlock, { accrueOnly: true });
  assert.equal(bonusAfterUnlock.activeBonusPrincipal, 15);
  assert.equal(bonusAfterUnlock.lockedBonusBalance, 0);
  const totalMiningPower = duringLock.depositMining.activePrincipal + bonusAfterUnlock.activeBonusPrincipal;
  const combinedDaily = Number((totalMiningPower * 0.3333).toFixed(4));
  assert.equal(totalMiningPower, 30);
  assert.equal(combinedDaily, 9.999);
  // Bonus principal remains strictly excluded from cash totalBalance and withdrawableBalance
  assert.equal(calculateUserBalances(state).totalBalance, 15);
  assert.equal(calculateUserBalances(state).withdrawableBalance, 0);
});

test('Frontend index.html includes exact withdrawal lock copy, Deposit $15 & Join Campaign CTA, and campaign daily estimate display', () => {
  const html = fs.readFileSync('./index.html', 'utf8');
  assert.ok(html.includes(NY_WITHDRAWAL_LOCK_MESSAGE));
  assert.ok(html.includes(NY_WITHDRAWAL_LOCK_CTA));
  assert.ok(html.includes('openDepositModal(15, "New Year 2027 Campaign")'));
  assert.ok(html.includes('Personal Deposit'));
  assert.ok(html.includes('New Year Bonus'));
  assert.ok(html.includes('Total Mining Power'));
  assert.ok(html.includes('$30.00'));
  assert.ok(html.includes('33.33% daily rate'));
  assert.ok(html.includes('&asymp; $10 USDT / DAY'));
  assert.ok(html.includes('Estimated Daily Mining Earnings'));
  assert.ok(html.includes('Estimated only.'));
  assert.ok(html.includes('status-refunded'));
});

test('Strict legacy $3 personal deposit eligibility excludes referral deposits, admin credits, referral rewards, campaign bonuses, and failed/pending/rejected/refunded deposits', () => {
  const excludedDeposits = [
    { id: 'ADJ-1', amount: 50, verifiedAmount: 50, status: 'Completed', credited: true, source: 'admin' },
    { id: 'DEP-A', amount: 20, verifiedAmount: 20, status: 'Completed', credited: true, source: 'admin_credit' },
    { id: 'DEP-B', amount: 20, verifiedAmount: 20, status: 'Completed', credited: true, isAdminCredit: true },
    { id: 'REF-1', amount: 30, verifiedAmount: 30, status: 'Completed', credited: true, source: 'referral_reward' },
    { id: 'DEP-C', amount: 30, verifiedAmount: 30, status: 'Completed', credited: true, source: 'referral_deposit' },
    { id: 'DEP-D', amount: 30, verifiedAmount: 30, status: 'Completed', credited: true, isReferralDeposit: true },
    { id: 'NY2027-BONUS-1', amount: 15, verifiedAmount: 15, status: 'Locked (120h)', credited: true, source: 'campaign_bonus' },
    { id: 'DEP-E', amount: 15, verifiedAmount: 15, status: 'Completed', credited: true, isBonus: true },
    { id: 'DEP-F', amount: 15, verifiedAmount: 15, status: 'Completed', credited: true, reversed: true },
    { id: 'DEP-G', amount: 15, verifiedAmount: 15, status: 'Completed', credited: true, refunded: true },
    { id: 'DEP-H', amount: 15, verifiedAmount: 15, status: 'Pending Review', credited: false },
    { id: 'DEP-I', amount: 15, verifiedAmount: 15, status: 'Rejected', credited: false },
    { id: 'DEP-J', amount: 15, verifiedAmount: 15, status: 'Failed', credited: false }
  ];
  for (const dep of excludedDeposits) {
    assert.equal(
      hasQualifyingPersonalLegacyDeposit({ userId: '5001', deposits: [dep] }),
      false,
      `Must exclude non-personal or non-credited deposit ${dep.id}`
    );
  }
  assert.equal(
    hasQualifyingPersonalLegacyDeposit({
      userId: '5001',
      deposits: [{ id: 'DEP-OK', userId: '5001', amount: 3, verifiedAmount: 3, status: 'Locked (120h)', credited: true }]
    }),
    true
  );
});

test('One-time migration rejects unauthenticated callers and stays blocked in scheduled() without explicit authorization', async () => {
  const now = Date.now();
  const { env, kv } = makeEnv({
    'zenivora:users:index': ['6001'],
    'zenivora:user:6001': {
      userId: '6001',
      balance: 1,
      reservedBalance: 5,
      deposits: [{ id: 'D-6001', userId: '6001', amount: 5, verifiedAmount: 5, status: 'Completed', credited: true, approvedAt: now - 100000 }],
      withdrawals: [{ id: 'WD-6001', referenceId: 'WD-6001', userId: '6001', amount: 5, wallet: VALID_WALLET, status: 'Pending', createdAt: now - 50000 }]
    },
    'zenivora:withdrawals:global': [
      { id: 'WD-6001', referenceId: 'WD-6001', userId: '6001', amount: 5, wallet: VALID_WALLET, status: 'Pending', createdAt: now - 50000 }
    ]
  });

  // Unauthenticated access to all 3 migration endpoints must return 401
  const rStatus = await worker.fetch(new Request('https://example.com/api/admin/withdrawals/policy-refund/migration/status'), env);
  assert.equal(rStatus.status, 401);
  const rAuth = await worker.fetch(new Request('https://example.com/api/admin/withdrawals/policy-refund/migration/authorize', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirmExecute: true })
  }), env);
  assert.equal(rAuth.status, 401);
  const rStep = await worker.fetch(new Request('https://example.com/api/admin/withdrawals/policy-refund/migration/run-step', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({})
  }), env);
  assert.equal(rStep.status, 401);

  // Scheduled cron without authorization MUST NOT execute refunds
  await worker.scheduled({ scheduledTime: now }, env, null);
  const after = await kv.get('zenivora:user:6001', 'json');
  assert.equal(after.balance, 1);
  assert.equal(after.reservedBalance, 5);
  assert.equal(after.withdrawals[0].status, 'Pending');
});

test('One-time migration halts safely with ZERO refunds on accounting inconsistencies or planHash mismatch', async () => {
  const now = Date.now();
  const { env, kv } = makeEnv({
    'zenivora:users:index': ['7001'],
    'zenivora:user:7001': {
      userId: '7001',
      balance: 2,
      reservedBalance: 3, // Inconsistent: less than $10 pending withdrawal!
      deposits: [{ id: 'D-7001', userId: '7001', amount: 10, verifiedAmount: 10, status: 'Completed', credited: true, approvedAt: now - 100000 }],
      withdrawals: [{ id: 'WD-7001', referenceId: 'WD-7001', userId: '7001', amount: 10, wallet: VALID_WALLET, status: 'Pending', createdAt: now - 50000 }]
    },
    'zenivora:withdrawals:global': [
      { id: 'WD-7001', referenceId: 'WD-7001', userId: '7001', amount: 10, wallet: VALID_WALLET, status: 'Pending', createdAt: now - 50000 }
    ]
  });
  env.POLICY_REFUND_MIGRATION_AUTHORIZED = 'true';
  env.POLICY_REFUND_MIGRATION_AUTHORIZED_BY = 'ops_lead';

  await worker.scheduled({ scheduledTime: now }, env, null);
  const after = await kv.get('zenivora:user:7001', 'json');
  assert.equal(after.balance, 2);
  assert.equal(after.reservedBalance, 3);
  assert.equal(after.withdrawals[0].status, 'Pending');

  const stRes = await worker.fetch(new Request('https://example.com/api/admin/withdrawals/policy-refund/migration/status', {
    headers: { 'X-Admin-Secret': env.ADMIN_SECRET }
  }), env);
  const stBody = await stRes.json();
  assert.equal(stBody.migration.status, 'halted_inconsistency');
  assert.equal(stBody.migration.haltedReason, 'ACCOUNTING_INCONSISTENCY_OR_DUPLICATE');
  assert.equal(stBody.migration.refundedWithdrawals, 0);
  assert.ok(stBody.migration.dryRunSummary.haltedReasons.some(r => r.startsWith('RESERVED_BELOW_PENDING:7001')));

  // Verify PLAN_HASH_MISMATCH also halts before refunding
  const env2Obj = makeEnv({
    'zenivora:users:index': ['7002'],
    'zenivora:user:7002': {
      userId: '7002',
      balance: 2,
      reservedBalance: 10,
      deposits: [{ id: 'D-7002', userId: '7002', amount: 10, verifiedAmount: 10, status: 'Completed', credited: true, approvedAt: now - 100000 }],
      withdrawals: [{ id: 'WD-7002', referenceId: 'WD-7002', userId: '7002', amount: 10, wallet: VALID_WALLET, status: 'Pending', createdAt: now - 50000 }]
    },
    'zenivora:withdrawals:global': [
      { id: 'WD-7002', referenceId: 'WD-7002', userId: '7002', amount: 10, wallet: VALID_WALLET, status: 'Pending', createdAt: now - 50000 }
    ]
  });
  const authRes = await worker.fetch(new Request('https://example.com/api/admin/withdrawals/policy-refund/migration/authorize', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Admin-Secret': env2Obj.env.ADMIN_SECRET },
    body: JSON.stringify({ confirmExecute: true, expectedPlanHash: 'plan_wrong_hash_0' })
  }), env2Obj.env);
  assert.equal(authRes.status, 409);
  const authBody = await authRes.json();
  assert.equal(authBody.error, 'PLAN_HASH_MISMATCH');
  assert.equal((await env2Obj.kv.get('zenivora:user:7002', 'json')).balance, 2);
});

test('One-time migration executes in batches, preserves Paid/excluded users, recovers from expired lease lock, never double-refunds, and locks permanently after completion', async () => {
  const now = Date.now();
  const { env, kv } = makeEnv({
    'zenivora:users:index': ['8001', '8002', '8003'],
    'zenivora:user:8001': {
      userId: '8001',
      balance: 1,
      reservedBalance: 12,
      deposits: [{ id: 'D-8001', userId: '8001', amount: 5, verifiedAmount: 5, status: 'Completed', credited: true, approvedAt: now - 200000 }],
      withdrawals: [
        { id: 'WD-8001-P', referenceId: 'WD-8001-P', userId: '8001', amount: 5, wallet: VALID_WALLET, status: 'Pending', createdAt: now - 90000 },
        { id: 'WD-8001-PR', referenceId: 'WD-8001-PR', userId: '8001', amount: 7, wallet: VALID_WALLET, status: 'Processing', createdAt: now - 10000 },
        { id: 'WD-8001-PAID', referenceId: 'WD-8001-PAID', userId: '8001', amount: 4, wallet: VALID_WALLET, status: 'Paid', createdAt: now - 150000 },
        { id: 'WD-8001-REJ', referenceId: 'WD-8001-REJ', userId: '8001', amount: 3, wallet: VALID_WALLET, status: 'Rejected', createdAt: now - 140000 }
      ]
    },
    'zenivora:user:8002': {
      userId: '8002',
      balance: 2,
      reservedBalance: 8,
      deposits: [{ id: 'D-8002', userId: '8002', amount: 15, verifiedAmount: 15, status: 'Locked (120h)', credited: true, approvedAt: now - 100000 }],
      withdrawals: [
        { id: 'WD-8002-P', referenceId: 'WD-8002-P', userId: '8002', amount: 8, wallet: VALID_WALLET, status: 'Pending', createdAt: now - 50000 }
      ]
    },
    'zenivora:user:8003': {
      // Only admin credit — MUST NOT be refunded
      userId: '8003',
      balance: 0,
      reservedBalance: 10,
      deposits: [{ id: 'ADJ-8003', userId: '8003', amount: 25, verifiedAmount: 25, status: 'Completed', credited: true, source: 'admin' }],
      withdrawals: [
        { id: 'WD-8003-P', referenceId: 'WD-8003-P', userId: '8003', amount: 10, wallet: VALID_WALLET, status: 'Pending', createdAt: now - 50000 }
      ]
    },
    'zenivora:withdrawals:global': [
      { id: 'WD-8001-P', referenceId: 'WD-8001-P', userId: '8001', amount: 5, wallet: VALID_WALLET, status: 'Pending', createdAt: now - 90000 },
      { id: 'WD-8001-PR', referenceId: 'WD-8001-PR', userId: '8001', amount: 7, wallet: VALID_WALLET, status: 'Processing', createdAt: now - 10000 },
      { id: 'WD-8001-PAID', referenceId: 'WD-8001-PAID', userId: '8001', amount: 4, wallet: VALID_WALLET, status: 'Paid', createdAt: now - 150000 },
      { id: 'WD-8001-REJ', referenceId: 'WD-8001-REJ', userId: '8001', amount: 3, wallet: VALID_WALLET, status: 'Rejected', createdAt: now - 140000 },
      { id: 'WD-8002-P', referenceId: 'WD-8002-P', userId: '8002', amount: 8, wallet: VALID_WALLET, status: 'Pending', createdAt: now - 50000 },
      { id: 'WD-8003-P', referenceId: 'WD-8003-P', userId: '8003', amount: 10, wallet: VALID_WALLET, status: 'Pending', createdAt: now - 50000 }
    ]
  });

  // Batch 1 (batchSize: 1) via authorized admin endpoint
  const step1Res = await worker.fetch(new Request('https://example.com/api/admin/withdrawals/policy-refund/migration/authorize', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Admin-Secret': env.ADMIN_SECRET },
    body: JSON.stringify({ confirmExecute: true, batchSize: 1 })
  }), env);
  assert.equal(step1Res.status, 200);
  const step1Body = await step1Res.json();
  assert.equal(step1Body.migration.status, 'executing');
  assert.equal(step1Body.migration.totalTargetUsers, 2);
  assert.equal(step1Body.migration.cursor, 1);
  assert.equal(step1Body.migration.refundedWithdrawals, 2);
  assert.equal(step1Body.migration.totalRefundedAmount, 12);

  // Simulate active lock contention from a concurrent cron tick
  const migDoName = `migration:${POLICY_REFUND_MIGRATION_ID}`;
  const origState = env.REFERRAL_GIFT_DO._inspect(migDoName).policy_refund_migration_state;
  origState.lock = { ownerId: 'other_worker', acquiredAt: now, expiresAt: now + 120000 };
  env.REFERRAL_GIFT_DO._seedRaw(migDoName, 'policy_refund_migration_state', origState);

  const lockedRes = await worker.fetch(new Request('https://example.com/api/admin/withdrawals/policy-refund/migration/run-step', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Admin-Secret': env.ADMIN_SECRET },
    body: JSON.stringify({ batchSize: 1 })
  }), env);
  const lockedBody = await lockedRes.json();
  assert.equal(lockedBody.skipped, true);
  assert.equal(lockedBody.reason, 'LOCKED_BY_ANOTHER_RUN');

  // Simulate expired lease after Worker restart + rewind cursor to 0 to prove ZERO double-refunds!
  origState.lock = { ownerId: 'crashed_worker', acquiredAt: now - 600000, expiresAt: now - 1000 };
  origState.cursor = 0;
  env.REFERRAL_GIFT_DO._seedRaw(migDoName, 'policy_refund_migration_state', origState);

  // Resume via scheduled cron trigger (batchSize default 10 finishes both users)
  await worker.scheduled({ scheduledTime: now + 5000 }, env, null);

  const u8001 = await kv.get('zenivora:user:8001', 'json');
  const u8002 = await kv.get('zenivora:user:8002', 'json');
  const u8003 = await kv.get('zenivora:user:8003', 'json');
  // 8001: $1 + $5 + $7 = $13 (NOT double-refunded despite cursor rewind!)
  assert.equal(u8001.balance, 13);
  assert.equal(u8001.reservedBalance, 0);
  assert.equal(u8001.withdrawals.find(w => w.id === 'WD-8001-P').status, 'Refunded');
  assert.equal(u8001.withdrawals.find(w => w.id === 'WD-8001-PR').status, 'Refunded');
  assert.equal(u8001.withdrawals.find(w => w.id === 'WD-8001-PAID').status, 'Paid');
  assert.equal(u8001.withdrawals.find(w => w.id === 'WD-8001-REJ').status, 'Rejected');
  assert.equal(u8001.withdrawalRefunds.length, 2);
  assert.ok(u8001.withdrawalRefunds.every(r => r.reason === POLICY_REFUND_REASON));

  // 8002: $2 + $8 = $10
  assert.equal(u8002.balance, 10);
  assert.equal(u8002.reservedBalance, 0);
  assert.equal(u8002.withdrawals[0].status, 'Refunded');

  // 8003 (admin credit only): completely untouched!
  assert.equal(u8003.balance, 0);
  assert.equal(u8003.reservedBalance, 10);
  assert.equal(u8003.withdrawals[0].status, 'Pending');

  // KV mirror shows completed
  const mirror = await kv.get(POLICY_REFUND_MIGRATION_STATUS_KEY, 'json');
  assert.equal(mirror.status, 'completed');

  // Subsequent authorize attempt MUST fail 409 ALREADY_COMPLETED
  const rerunAuth = await worker.fetch(new Request('https://example.com/api/admin/withdrawals/policy-refund/migration/authorize', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Admin-Secret': env.ADMIN_SECRET },
    body: JSON.stringify({ confirmExecute: true })
  }), env);
  assert.equal(rerunAuth.status, 409);
  assert.equal((await rerunAuth.json()).error, 'ALREADY_COMPLETED');

  // Subsequent scheduled tick MUST skip immediately and never touch balances
  await worker.scheduled({ scheduledTime: now + 300000 }, env, null);
  assert.equal((await kv.get('zenivora:user:8001', 'json')).balance, 13);
});

