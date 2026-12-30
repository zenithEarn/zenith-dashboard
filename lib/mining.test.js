import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_MINING_TIERS,
  FREE_MINING_COOLDOWN_MS,
  isDepositEligibleForMining,
  getUniqueCreditedDeposits,
  applyWithdrawalPrincipalReduction,
  restoreWithdrawalPrincipalReductions,
  reconcileDepositPrincipalsWithBalances,
  migrateSingleMiningPackageForUser,
  matchMiningTier,
  calculateFreeMiningAccrual,
  calculateDepositMiningSnapshot,
  syncDepositMiningState,
  claimUnifiedDailyMining
} from './mining.js';
import { calculateUserBalances, validateWithdrawalRequestAmount } from './balances.js';

const customTieredConfig = {
  miningEnabled: true,
  freeMiningReward: 0.01,
  miningTiers: [
    { id: 'starter', name: 'Starter', minAmount: 3, maxAmount: 14.99, dailyRate: 2.5, enabled: true },
    { id: 'bronze', name: 'Bronze', minAmount: 15, maxAmount: 24.99, dailyRate: 3.0, enabled: true },
    { id: 'silver', name: 'Silver', minAmount: 25, maxAmount: 49.99, dailyRate: 3.5, enabled: true },
    { id: 'gold', name: 'Gold', minAmount: 50, maxAmount: 99.99, dailyRate: 4.0, enabled: true },
    { id: 'vip', name: 'VIP', minAmount: 100, maxAmount: null, dailyRate: 4.5, enabled: true }
  ]
};

const baseConfig = {
  miningEnabled: true,
  freeMiningReward: 0.01,
  miningTiers: DEFAULT_MINING_TIERS
};

test('DEFAULT_MINING_TIERS uses 33.33% daily mining rate across all five deposit tiers', () => {
  assert.equal(DEFAULT_MINING_TIERS.length, 5);
  assert.deepEqual(
    DEFAULT_MINING_TIERS.map(t => ({ id: t.id, dailyRate: t.dailyRate })),
    [
      { id: 'starter', dailyRate: 33.33 },
      { id: 'bronze', dailyRate: 33.33 },
      { id: 'silver', dailyRate: 33.33 },
      { id: 'gold', dailyRate: 33.33 },
      { id: 'vip', dailyRate: 33.33 }
    ]
  );
});

test('$3 Starter deposit activates Starter tier immediately with $0.075/day deposit reward and $0.085/day combined while Free Mining stays $0.01/day', () => {
  const now = 1790000000000;
  const state = {
    balance: 0.36,
    lockedBalance: 3.00,
    totalEarned: 0.36,
    miningEarnings: 0.05,
    deposits: [
      {
        id: 'DEP-1',
        txid: '0x' + '1'.repeat(64),
        amount: 3.00,
        verifiedAmount: 3.00,
        status: 'Locked (120h)',
        credited: true,
        unlocked: false,
        approvedAt: now
      }
    ],
    rewardHistory: []
  };

  const res = syncDepositMiningState(state, customTieredConfig, now);
  assert.equal(res.depositMining.active, true);
  assert.equal(res.depositMining.tierId, 'starter');
  assert.equal(res.depositMining.tierName, 'Starter');
  assert.equal(res.depositMining.dailyRate, 2.5);
  assert.equal(res.depositMining.activePrincipal, 3.00);
  assert.equal(res.depositMining.dailyReward, 0.075);

  assert.equal(res.miningSummary.freeDailyReward, 0.01);
  assert.equal(res.miningSummary.depositDailyReward, 0.075);
  assert.equal(res.miningSummary.combinedDailyReward, 0.085);
  assert.equal(res.miningSummary.combinedMonthlyReward, 2.55);
  assert.equal(state.miningPower, 30);
});

test('all tier thresholds and percentages match exact daily deposit and combined rewards', () => {
  const cases = [
    { amount: 3, id: 'starter', name: 'Starter', rate: 2.5, depDaily: 0.075, combinedDaily: 0.085 },
    { amount: 14.99, id: 'starter', name: 'Starter', rate: 2.5, depDaily: 0.37475, combinedDaily: 0.38475 },
    { amount: 15, id: 'bronze', name: 'Bronze', rate: 3.0, depDaily: 0.45, combinedDaily: 0.46 },
    { amount: 25, id: 'silver', name: 'Silver', rate: 3.5, depDaily: 0.875, combinedDaily: 0.885 },
    { amount: 50, id: 'gold', name: 'Gold', rate: 4.0, depDaily: 2.0, combinedDaily: 2.01 },
    { amount: 100, id: 'vip', name: 'VIP', rate: 4.5, depDaily: 4.5, combinedDaily: 4.51 },
    { amount: 200, id: 'vip', name: 'VIP', rate: 4.5, depDaily: 9.0, combinedDaily: 9.01 }
  ];

  for (const c of cases) {
    const tier = matchMiningTier(c.amount, customTieredConfig.miningTiers);
    assert.ok(tier, `Expected tier for $${c.amount}`);
    assert.equal(tier.id, c.id);
    assert.equal(tier.name, c.name);
    assert.equal(tier.dailyRate, c.rate);

    const snap = calculateDepositMiningSnapshot({
      deposits: [{ id: `DEP-${c.amount}`, amount: c.amount, verifiedAmount: c.amount, status: 'Locked (120h)', credited: true }]
    }, customTieredConfig, 1790000000000);
    assert.equal(snap.depositMining.dailyReward, c.depDaily);
    assert.equal(snap.miningSummary.freeDailyReward, 0.01);
    assert.equal(snap.miningSummary.combinedDailyReward, c.combinedDaily);
  }
});

test('pending and rejected deposits do NOT activate Deposit Mining or increase reward', () => {
  const now = 1790000000000;
  const state = {
    balance: 0.36,
    lockedBalance: 0,
    deposits: [
      { id: 'DEP-P', txid: '0x' + '2'.repeat(64), amount: 50, status: 'Pending Review', credited: false },
      { id: 'DEP-R', txid: '0x' + '3'.repeat(64), amount: 100, status: 'Rejected', credited: false }
    ]
  };

  assert.equal(isDepositEligibleForMining(state.deposits[0]), false);
  assert.equal(isDepositEligibleForMining(state.deposits[1]), false);

  const res = syncDepositMiningState(state, baseConfig, now);
  assert.equal(res.depositMining.active, false);
  assert.equal(res.depositMining.tierId, null);
  assert.equal(res.depositMining.dailyReward, 0);
  assert.equal(res.miningSummary.freeDailyReward, 0.01);
  assert.equal(res.miningSummary.combinedDailyReward, 0.01);
  assert.equal(state.miningPower, 0);
});

test('does NOT activate mining twice for the same deposit ID or TXID and does not duplicate on repeated refreshes', () => {
  const t0 = 1790000000000;
  const tx = '0x' + '4'.repeat(64);
  const state = {
    balance: 0.36,
    lockedBalance: 3.00,
    totalEarned: 0.36,
    miningEarnings: 0.01,
    deposits: [
      { id: 'DEP-DUP', txid: tx, amount: 3, verifiedAmount: 3, status: 'Locked (120h)', credited: true, approvedAt: t0 },
      { id: 'DEP-DUP', txid: tx, amount: 3, verifiedAmount: 3, status: 'Locked (120h)', credited: true, approvedAt: t0 }
    ],
    rewardHistory: []
  };

  const first = syncDepositMiningState(state, customTieredConfig, t0);
  assert.equal(first.depositMining.activePrincipal, 3.00);
  assert.equal(first.depositMining.dailyReward, 0.075);
  assert.equal(state.depositMining.activatedDepositIds.length, 1);

  // Repeated refreshes immediately after t0 settle nothing
  for (let i = 1; i <= 5; i++) {
    const r = syncDepositMiningState(state, customTieredConfig, t0 + i * 1000);
    assert.equal(r.settledAmount, 0);
    assert.equal(state.balance, 0.36);
    assert.equal(state.miningEarnings, 0.01);
  }

  // Advance 24 hours: $0.075 accrues -> $0.075 settles cleanly, $0 pending
  const day1 = syncDepositMiningState(state, customTieredConfig, t0 + 86400000);
  assert.equal(day1.settledAmount, 0.075);
  assert.equal(state.balance, 0.435);
  assert.equal(state.miningEarnings, 0.085);
  assert.equal(state.depositMining.pendingAccrued, 0);

  // Repeated refreshes right at day 1 settle $0.00 (no duplication!)
  const repeat1 = syncDepositMiningState(state, customTieredConfig, t0 + 86400000);
  const repeat2 = syncDepositMiningState(state, customTieredConfig, t0 + 86400500);
  assert.equal(repeat1.settledAmount, 0);
  assert.equal(repeat2.settledAmount, 0);
  assert.equal(state.balance, 0.435);

  // Advance another 24 hours: $0.075 settles cleanly (2 days = $0.15 total)
  const day2 = syncDepositMiningState(state, customTieredConfig, t0 + 2 * 86400000);
  assert.equal(day2.settledAmount, 0.075);
  assert.equal(state.balance, 0.51);
  assert.equal(state.miningEarnings, 0.16);
  assert.equal(state.depositMining.totalEarned, 0.15);
  assert.equal(state.depositMining.pendingAccrued, 0);
});

test('120h unlock moves deposit from Locked (120h) to Completed while keeping Deposit Mining active without double-counting', () => {
  const t0 = 1790000000000;
  const state = {
    balance: 0.36,
    lockedBalance: 3.00,
    totalEarned: 0.36,
    miningEarnings: 0,
    deposits: [
      { id: 'DEP-LOCK', txid: '0x' + '5'.repeat(64), amount: 3, verifiedAmount: 3, status: 'Locked (120h)', credited: true, unlocked: false, approvedAt: t0 }
    ]
  };

  syncDepositMiningState(state, customTieredConfig, t0);
  assert.equal(state.depositMining.activePrincipal, 3);
  assert.equal(state.depositMining.dailyReward, 0.075);

  // Simulate 120h unlock
  state.deposits[0].status = 'Completed';
  state.deposits[0].unlocked = true;
  state.lockedBalance = 0;
  state.balance = 3.36;

  const afterUnlock = syncDepositMiningState(state, customTieredConfig, t0);
  assert.equal(afterUnlock.depositMining.active, true);
  assert.equal(afterUnlock.depositMining.activePrincipal, 3);
  assert.equal(afterUnlock.depositMining.dailyReward, 0.075);
  assert.equal(state.depositMining.activatedDepositIds.length, 1);
});

test('accrueOnly accumulates pendingAccrued and claimableReward without crediting balance until claim settles', () => {
  const t0 = 1790000000000;
  const state = {
    balance: 0.26,
    lockedBalance: 3.00,
    totalEarned: 0.26,
    miningEarnings: 0.01,
    deposits: [
      { id: 'DEP-ACCRUE', txid: '0x' + '6'.repeat(64), amount: 3, verifiedAmount: 3, status: 'Locked (120h)', credited: true, unlocked: false, approvedAt: t0 }
    ],
    rewardHistory: []
  };

  // Initial activation at t0 -> zero accrued, zero claimable
  const initSync = syncDepositMiningState(state, customTieredConfig, t0, { accrueOnly: true, activationTime: t0, initialAccrualAnchor: t0 });
  assert.equal(initSync.settledAmount, 0);
  assert.equal(initSync.depositMining.pendingAccrued, 0);
  assert.equal(initSync.depositMining.claimableReward, 0);
  assert.equal(state.balance, 0.26);

  // Immediately claiming at t0 + 60s settles nothing (cannot claim full daily rate before accrual)
  const tooEarlyClaim = syncDepositMiningState(state, customTieredConfig, t0 + 60000, { forceCommitAccrual: true });
  assert.equal(tooEarlyClaim.settledAmount, 0);
  assert.equal(state.balance, 0.26);

  // Advance 24h via passive accrueOnly poll: accrues $0.075 (claimable $0.075) without mutating balance yet
  const poll24h = syncDepositMiningState(state, customTieredConfig, t0 + 86400000, { accrueOnly: true });
  assert.equal(poll24h.settledAmount, 0);
  assert.equal(state.balance, 0.26);
  assert.equal(poll24h.depositMining.pendingAccrued, 0.075);
  assert.equal(poll24h.depositMining.claimableReward, 0.075);

  // Claim commits exact $0.075 leaving $0 pending
  const claim24h = syncDepositMiningState(state, customTieredConfig, t0 + 86400000, { forceCommitAccrual: true });
  assert.equal(claim24h.settledAmount, 0.075);
  assert.equal(state.balance, 0.335);
  assert.equal(state.depositMining.pendingAccrued, 0);
  assert.equal(claim24h.depositMining.claimableReward, 0);

  // Immediate repeat claim settles $0.00
  const repeatClaim = syncDepositMiningState(state, customTieredConfig, t0 + 86400100, { forceCommitAccrual: true });
  assert.equal(repeatClaim.settledAmount, 0);
  assert.equal(state.balance, 0.335);
});

test('preserves miningActivated flags so repeated passive polls do not repeatedly report newlyActivated or rewrite state', () => {
  const t0 = 1790000000000;
  const state = {
    balance: 0.36,
    lockedBalance: 3.00,
    totalEarned: 0.36,
    miningEarnings: 0,
    deposits: [
      { id: 'DEP-PERSIST', txid: '0x' + '7'.repeat(64), amount: 3, verifiedAmount: 3, status: 'Locked (120h)', credited: true, unlocked: false, approvedAt: t0 }
    ],
    rewardHistory: []
  };

  const first = syncDepositMiningState(state, baseConfig, t0, { accrueOnly: true });
  assert.equal(first.changed, true);
  assert.equal(first.shouldPersist, true);
  assert.equal(state.deposits[0].miningActivated, true);
  assert.equal(state.deposits[0].miningActivatedAt, t0);

  // Immediately re-reading state at the exact same timestamp should be a complete no-op
  const second = syncDepositMiningState(state, baseConfig, t0, { accrueOnly: true });
  assert.equal(second.changed, false);
  assert.equal(second.shouldPersist, false);
});

test('unified Daily Mining Claim combines Free ($0.01) + $3 Starter Deposit ($0.075) into $0.085 in one transaction and enforces strict 24h cooldown', () => {
  const t0 = 1790000000000;
  const oneDayAgo = t0 - FREE_MINING_COOLDOWN_MS;
  const state = {
    balance: 1.00,
    lockedBalance: 3.00,
    totalEarned: 1.00,
    miningEarnings: 0,
    lastFreeMiningClaimAt: oneDayAgo,
    nextFreeMiningClaimAt: t0,
    deposits: [
      {
        id: 'DEP-UNIFIED-1',
        txid: '0x' + '8'.repeat(64),
        amount: 3.00,
        verifiedAmount: 3.00,
        status: 'Locked (120h)',
        credited: true,
        unlocked: false,
        approvedAt: oneDayAgo,
        miningActivated: true,
        miningActivatedAt: oneDayAgo
      }
    ],
    depositMining: {
      active: true,
      tierId: 'starter',
      tierName: 'Starter',
      dailyRate: 2.5,
      activePrincipal: 3.00,
      dailyReward: 0.075,
      pendingAccrued: 0,
      lastAccruedAt: oneDayAgo,
      totalEarned: 0,
      activatedDepositIds: ['DEP-UNIFIED-1']
    },
    rewardHistory: []
  };

  // Pre-claim snapshot shows combined $0.085 claimable
  const snap = calculateDepositMiningSnapshot(state, customTieredConfig, t0);
  assert.equal(snap.miningSummary.freeClaimableReward, 0.01);
  assert.equal(snap.miningSummary.depositClaimableReward, 0.075);
  assert.equal(snap.miningSummary.totalClaimableReward, 0.085);
  assert.equal(snap.miningSummary.canClaim, true);

  // Single unified claim credits exact $0.085
  const claimRes = claimUnifiedDailyMining(state, customTieredConfig, t0);
  assert.equal(claimRes.ok, true);
  assert.equal(claimRes.claimed, true);
  assert.equal(claimRes.reward, 0.085);
  assert.equal(claimRes.freeClaimed, 0.01);
  assert.equal(claimRes.depositClaimed, 0.075);
  assert.equal(claimRes.balance, 1.085);
  assert.equal(state.balance, 1.085);
  assert.equal(state.totalEarned, 1.085);
  assert.equal(state.miningEarnings, 0.085);
  assert.equal(state.lastFreeMiningClaimAt, t0);
  assert.equal(state.nextFreeMiningClaimAt, t0 + FREE_MINING_COOLDOWN_MS);
  assert.equal(state.rewardHistory.filter(r => r.type === 'free_mining').length, 1);
  assert.equal(state.rewardHistory.filter(r => r.type === 'deposit_mining').length, 1);

  // Immediate repeat claim is rejected strictly
  const repeat = claimUnifiedDailyMining(state, customTieredConfig, t0 + 1000);
  assert.equal(repeat.ok, false);
  assert.equal(repeat.claimed, false);
  assert.equal(repeat.statusCode, 429);
  assert.equal(repeat.error, 'COOLDOWN_ACTIVE');
  assert.equal(state.balance, 1.085);

  // Mid-cooldown at 12h: Deposit accrues $0.0375 in background without being lost or prematurely claimable
  const at12h = claimUnifiedDailyMining(state, customTieredConfig, t0 + 12 * 3600 * 1000);
  assert.equal(at12h.ok, false);
  assert.equal(at12h.error, 'COOLDOWN_ACTIVE');
  assert.equal(at12h.remainingSeconds, 12 * 3600);
  assert.equal(at12h.miningSummary.totalClaimableReward, 0);
  assert.equal(state.depositMining.pendingAccrued, 0.0375);
  assert.equal(state.balance, 1.085);

  // At 23h 59m 59s: still blocked
  const at23h59m59s = claimUnifiedDailyMining(state, customTieredConfig, t0 + FREE_MINING_COOLDOWN_MS - 1000);
  assert.equal(at23h59m59s.ok, false);
  assert.equal(at23h59m59s.error, 'COOLDOWN_ACTIVE');
  assert.equal(at23h59m59s.remainingSeconds, 1);

  // Full 24h later: Claim succeeds again for full combined $0.085
  const nextDayClaim = claimUnifiedDailyMining(state, customTieredConfig, t0 + FREE_MINING_COOLDOWN_MS);
  assert.equal(nextDayClaim.ok, true);
  assert.equal(nextDayClaim.reward, 0.085);
  assert.equal(nextDayClaim.freeClaimed, 0.01);
  assert.equal(nextDayClaim.depositClaimed, 0.075);
  assert.equal(state.balance, 1.17);
  assert.equal(state.miningEarnings, 0.17);
});

test('Gift Pack rewards never appear in or mix with Daily Mining Claim', () => {
  const t0 = 1790000000000;
  const oneDayAgo = t0 - FREE_MINING_COOLDOWN_MS;
  const state = {
    balance: 0.50,
    lockedBalance: 3.00,
    totalEarned: 0.52,
    miningEarnings: 0,
    lastFreeMiningClaimAt: oneDayAgo,
    nextFreeMiningClaimAt: t0,
    giftPacks: {
      totalEarned: 2,
      openedTotal: 1,
      availablePacks: 1,
      pendingReward: 0.02,
      pendingRewardPackId: 'PACK-99'
    },
    deposits: [
      {
        id: 'DEP-GIFT-SEP',
        txid: '0x' + '9'.repeat(64),
        amount: 3.00,
        verifiedAmount: 3.00,
        status: 'Locked (120h)',
        credited: true,
        approvedAt: oneDayAgo,
        miningActivated: true,
        miningActivatedAt: oneDayAgo
      }
    ],
    depositMining: {
      active: true,
      tierId: 'starter',
      tierName: 'Starter',
      dailyRate: 2.5,
      activePrincipal: 3.00,
      dailyReward: 0.075,
      pendingAccrued: 0,
      lastAccruedAt: oneDayAgo,
      totalEarned: 0,
      activatedDepositIds: ['DEP-GIFT-SEP']
    },
    rewardHistory: [
      { type: 'gift_pack', taskId: 'gift_pack', amount: 0.02, claimedAt: t0 - 3600000 }
    ]
  };

  const snap = calculateDepositMiningSnapshot(state, customTieredConfig, t0);
  assert.equal(snap.miningSummary.totalClaimableReward, 0.085);

  const claimRes = claimUnifiedDailyMining(state, customTieredConfig, t0);
  assert.equal(claimRes.ok, true);
  assert.equal(claimRes.reward, 0.085);
  assert.equal(state.balance, 0.585);
  // Pending Gift Pack reward stays completely untouched
  assert.equal(state.giftPacks.pendingReward, 0.02);
  assert.equal(state.giftPacks.pendingRewardPackId, 'PACK-99');
  assert.equal(state.miningEarnings, 0.085);
});

test('does not claim unaccrued Deposit Mining rewards right after deposit approval and rolls back cleanly on persistence failure', () => {
  const t0 = 1790000000000;
  const state = {
    balance: 0.25,
    lockedBalance: 3.00,
    totalEarned: 0.25,
    miningEarnings: 0,
    lastFreeMiningClaimAt: null,
    nextFreeMiningClaimAt: null,
    deposits: [
      {
        id: 'DEP-JUST-APPROVED',
        txid: '0x' + 'a'.repeat(64),
        amount: 3.00,
        verifiedAmount: 3.00,
        status: 'Locked (120h)',
        credited: true,
        approvedAt: t0
      }
    ],
    rewardHistory: []
  };

  // Simulated persistence failure rolls back completely without losing prior state
  assert.throws(() => {
    claimUnifiedDailyMining(state, baseConfig, t0, {
      persistFn: () => {
        throw new Error('DISK_WRITE_FAILED');
      }
    });
  }, /DISK_WRITE_FAILED/);

  assert.equal(state.balance, 0.25);
  assert.equal(state.totalEarned, 0.25);
  assert.equal(state.miningEarnings, 0);
  assert.equal(state.lastFreeMiningClaimAt, null);
  assert.equal(state.nextFreeMiningClaimAt, null);
  assert.equal(state.rewardHistory.length, 0);

  // Successful claim right after t0 only settles accrued Free Mining ($0.01), NOT unaccrued Deposit ($0.075)
  const freeOnly = claimUnifiedDailyMining(state, baseConfig, t0);
  assert.equal(freeOnly.ok, true);
  assert.equal(freeOnly.freeClaimed, 0.01);
  assert.equal(freeOnly.depositClaimed, 0);
  assert.equal(freeOnly.reward, 0.01);
  assert.equal(state.balance, 0.26);

  // Global mining pause blocks claims safely
  const pausedState = { ...state, lastFreeMiningClaimAt: null, nextFreeMiningClaimAt: null };
  const pausedRes = claimUnifiedDailyMining(pausedState, { ...baseConfig, miningEnabled: false }, t0 + FREE_MINING_COOLDOWN_MS);
  assert.equal(pausedRes.ok, false);
  assert.equal(pausedRes.statusCode, 403);
  assert.equal(pausedRes.error, 'MINING_DISABLED');
  assert.equal(calculateFreeMiningAccrual(pausedState, baseConfig, t0).eligible, true);
});

test('Scenario 1-6: ONLY ONE active deposit package per user ($15 activates Bronze 3% only, never Starter 2.5% + Bronze 3%; <$3 deactivates)', () => {
  const now = 1790000000000;

  // Below $3 -> No active deposit mining package
  const below3 = calculateDepositMiningSnapshot({
    balance: 2.99,
    lockedBalance: 0,
    deposits: [{ id: 'D-LOW', amount: 2.99, verifiedAmount: 2.99, status: 'Completed', unlocked: true, credited: true }]
  }, customTieredConfig, now);
  assert.equal(below3.depositMining.active, false);
  assert.equal(below3.depositMining.tierId, null);
  assert.equal(below3.depositMining.dailyRate, 0);
  assert.equal(below3.depositMining.dailyReward, 0);
  assert.equal(below3.miningSummary.freeDailyReward, 0.01);
  assert.equal(below3.miningSummary.combinedDailyReward, 0.01);

  // $15 deposit (single or combined $3 + $12) -> ONLY Bronze (3%), NEVER Starter + Bronze (5.5%)
  const at15 = syncDepositMiningState({
    balance: 0,
    lockedBalance: 15,
    deposits: [
      { id: 'D-1', amount: 3, verifiedAmount: 3, status: 'Locked (120h)', credited: true, approvedAt: now - 3600000 },
      { id: 'D-2', amount: 12, verifiedAmount: 12, status: 'Locked (120h)', credited: true, approvedAt: now }
    ]
  }, customTieredConfig, now);
  assert.equal(at15.depositMining.active, true);
  assert.equal(at15.depositMining.tierId, 'bronze');
  assert.equal(at15.depositMining.tierName, 'Bronze');
  assert.equal(at15.depositMining.dailyRate, 3);
  assert.equal(at15.depositMining.activePrincipal, 15);
  assert.equal(at15.depositMining.dailyReward, 0.45);
  assert.equal(at15.miningSummary.freeDailyReward, 0.01);
  assert.equal(at15.miningSummary.combinedDailyReward, 0.46);
  assert.equal(at15.miningSummary.eligibleDepositPrincipal, 15);
});

test('Scenario 7 & 12: Withdrawal reducing $15 -> $10 downgrades Bronze to Starter immediately and preserves exact boundary accruals across package change', () => {
  const t0 = 1790000000000;
  const twelveHours = 12 * 3600 * 1000;
  const tMid = t0 + twelveHours;
  const tEnd = t0 + 24 * 3600 * 1000;

  const state = {
    userId: 'U-DOWNGRADE',
    balance: 15.00, // unlocked deposit principal of $15
    lockedBalance: 0,
    totalEarned: 0,
    miningEarnings: 0,
    lastFreeMiningClaimAt: t0,
    nextFreeMiningClaimAt: tEnd,
    deposits: [
      {
        id: 'DEP-15-UNLOCKED',
        txid: '0x' + 'b'.repeat(64),
        amount: 15.00,
        verifiedAmount: 15.00,
        status: 'Completed',
        credited: true,
        unlocked: true,
        approvedAt: t0 - 120 * 3600 * 1000,
        unlockedAt: t0
      }
    ],
    withdrawals: [],
    rewardHistory: []
  };

  syncDepositMiningState(state, customTieredConfig, t0, { accrueOnly: true, forceCommitAccrual: true });
  assert.equal(state.depositMining.tierId, 'bronze');
  assert.equal(state.depositMining.dailyReward, 0.45);

  // At 12h: user withdraws $5.00, leaving $10.00 remaining unlocked deposit principal.
  // First lock in 12h accrued at Bronze ($0.45 * 0.5 = $0.225):
  syncDepositMiningState(state, customTieredConfig, tMid, { accrueOnly: true, forceCommitAccrual: true });
  assert.equal(state.depositMining.pendingAccrued, 0.225);

  state.balance = 10.00;
  const red = applyWithdrawalPrincipalReduction(state, state.balance);
  assert.equal(red.reducedTotal, 5.00);
  assert.deepEqual(red.reductions, [{ depositId: 'DEP-15-UNLOCKED', amount: 5.00 }]);

  // Immediately recalculate single active package -> downgrades Bronze -> Starter ($10 * 2.5% = $0.25/day)
  const postWd = syncDepositMiningState(state, customTieredConfig, tMid, { accrueOnly: true, forceCommitAccrual: true });
  assert.equal(postWd.depositMining.active, true);
  assert.equal(postWd.depositMining.tierId, 'starter');
  assert.equal(postWd.depositMining.tierName, 'Starter');
  assert.equal(postWd.depositMining.dailyRate, 2.5);
  assert.equal(postWd.depositMining.activePrincipal, 10.00);
  assert.equal(postWd.depositMining.dailyReward, 0.25);
  assert.equal(postWd.miningSummary.combinedDailyReward, 0.26);
  assert.equal(postWd.depositMining.pendingAccrued, 0.225);

  // Advance final 12h at Starter ($0.25 * 0.5 = $0.125): total accrued deposit reward = $0.225 + $0.125 = $0.35 + $0.01 Free = $0.36
  const claimRes = claimUnifiedDailyMining(state, customTieredConfig, tEnd);
  assert.equal(claimRes.ok, true);
  assert.equal(claimRes.depositClaimed, 0.35);
  assert.equal(claimRes.freeClaimed, 0.01);
  assert.equal(claimRes.reward, 0.36);
  assert.equal(state.balance, 10.36);
  assert.equal(state.depositMining.tierId, 'starter');
});

test('Scenario 8 & 9: Withdrawal reducing $3 -> <$3 deactivates deposit mining, preserves already accrued rewards as claimable, and keeps Free Mining active independently', () => {
  const t0 = 1790000000000;
  const twelveHours = 12 * 3600 * 1000;
  const tMid = t0 + twelveHours;
  const tEnd = t0 + 24 * 3600 * 1000;

  const state = {
    userId: 'U-DEACTIVATE',
    balance: 3.00,
    lockedBalance: 0,
    totalEarned: 0,
    miningEarnings: 0,
    lastFreeMiningClaimAt: t0,
    nextFreeMiningClaimAt: tEnd,
    deposits: [
      {
        id: 'DEP-3-UNLOCKED',
        txid: '0x' + 'c'.repeat(64),
        amount: 3.00,
        verifiedAmount: 3.00,
        status: 'Completed',
        credited: true,
        unlocked: true,
        approvedAt: t0 - 120 * 3600 * 1000,
        unlockedAt: t0
      }
    ],
    rewardHistory: []
  };

  syncDepositMiningState(state, customTieredConfig, t0, { accrueOnly: true, forceCommitAccrual: true });
  assert.equal(state.depositMining.tierId, 'starter');

  // At 12h: commit $0.0375 earned at Starter, then withdraw $0.50 leaving $2.50 (< $3)
  syncDepositMiningState(state, customTieredConfig, tMid, { accrueOnly: true, forceCommitAccrual: true });
  assert.equal(state.depositMining.pendingAccrued, 0.0375);

  state.balance = 2.50;
  const red = applyWithdrawalPrincipalReduction(state, state.balance);
  assert.equal(red.reducedTotal, 0.50);

  const afterWd = syncDepositMiningState(state, customTieredConfig, tMid, { accrueOnly: true, forceCommitAccrual: true });
  assert.equal(afterWd.depositMining.active, false);
  assert.equal(afterWd.depositMining.tierId, null);
  assert.equal(afterWd.depositMining.activePrincipal, 2.50);
  assert.equal(afterWd.depositMining.dailyReward, 0);
  assert.equal(afterWd.miningSummary.freeDailyReward, 0.01);
  assert.equal(afterWd.miningSummary.combinedDailyReward, 0.01);
  assert.equal(afterWd.depositMining.pendingAccrued, 0.0375);

  // At 24h: no new deposit reward accrues during remaining 12h, and pre-deactivation $0.0375 settles at $0.037 (preserving $0.0005 pending) + $0.01 Free = $0.047
  const claimRes = claimUnifiedDailyMining(state, customTieredConfig, tEnd);
  assert.equal(claimRes.ok, true);
  assert.equal(claimRes.freeClaimed, 0.01);
  assert.equal(claimRes.depositClaimed, 0.037);
  assert.equal(claimRes.reward, 0.047);
  assert.equal(state.balance, 2.547);
  assert.equal(state.depositMining.pendingAccrued, 0.0005);
});

test('Scenario 10 & Withdrawal of earned rewards only: Non-deposit credits (Gift Pack, Referral, Admin main credit) NEVER qualify as deposit principal, and withdrawing rewards does not downgrade active deposit', () => {
  const now = 1790000000000;

  // User with $20 earned purely from Gift Packs, referrals, and task/free mining (zero deposits) -> No Deposit Tier!
  const nonDepositUser = {
    balance: 20.00,
    lockedBalance: 0,
    totalEarned: 20.00,
    referralEarnings: 10.00,
    deposits: [],
    rewardHistory: [
      { type: 'gift_pack', amount: 5.00, claimedAt: now },
      { type: 'referral_commission', amount: 10.00, claimedAt: now }
    ]
  };
  const snapNoDep = syncDepositMiningState(nonDepositUser, baseConfig, now);
  assert.equal(snapNoDep.depositMining.active, false);
  assert.equal(snapNoDep.depositMining.tierId, null);
  assert.equal(snapNoDep.depositMining.activePrincipal, 0);
  assert.equal(snapNoDep.depositMining.dailyReward, 0);
  assert.equal(snapNoDep.miningSummary.freeDailyReward, 0.01);

  // User with $15 unlocked deposit + $5 Gift Pack/earned balance = $20 balance.
  // Eligible deposit principal stays $15 (Bronze), NOT $20!
  // Withdrawing $5 earned rewards leaves $15 balance -> Bronze remains active without downgrade.
  const mixedUser = {
    balance: 20.00,
    lockedBalance: 0,
    deposits: [
      { id: 'DEP-15', amount: 15.00, verifiedAmount: 15.00, status: 'Completed', credited: true, unlocked: true, approvedAt: now }
    ]
  };
  const beforeWd = syncDepositMiningState(mixedUser, baseConfig, now);
  assert.equal(beforeWd.depositMining.tierId, 'bronze');
  assert.equal(beforeWd.depositMining.activePrincipal, 15.00);

  mixedUser.balance = 15.00;
  const red = applyWithdrawalPrincipalReduction(mixedUser, mixedUser.balance);
  assert.equal(red.reducedTotal, 0);
  const afterWd = syncDepositMiningState(mixedUser, baseConfig, now);
  assert.equal(afterWd.depositMining.tierId, 'bronze');
  assert.equal(afterWd.depositMining.activePrincipal, 15.00);
});

test('Locked deposits cannot be withdrawn early; admin rejection of withdrawal restores reduced deposit principal; idempotent migration fixes legacy/multi-tier records safely', () => {
  const now = 1790000000000;

  // 1. Locked $15 deposit with $1.00 earned withdrawable balance blocks $5 withdrawal
  const lockedUser = {
    balance: 1.00,
    lockedBalance: 15.00,
    deposits: [{ id: 'DEP-LOCKED-15', amount: 15, verifiedAmount: 15, status: 'Locked (120h)', credited: true, unlocked: false, approvedAt: now }]
  };
  assert.equal(validateWithdrawalRequestAmount(lockedUser, 5.00, { minWithdrawal: 0.10 }).error, 'INSUFFICIENT_BALANCE');
  assert.equal(calculateUserBalances(lockedUser).totalBalance, 16.00);

  // 2. Rejected withdrawal restores principal and re-upgrades Starter -> Bronze
  const wdUser = {
    balance: 15.00,
    lockedBalance: 0,
    deposits: [{ id: 'DEP-U15', amount: 15, verifiedAmount: 15, status: 'Completed', credited: true, unlocked: true, approvedAt: now }]
  };
  wdUser.balance = 10.00;
  const reduction = applyWithdrawalPrincipalReduction(wdUser, wdUser.balance);
  assert.equal(reduction.reducedTotal, 5.00);
  assert.equal(syncDepositMiningState(wdUser, baseConfig, now).depositMining.tierId, 'starter');

  // Admin rejects withdrawal -> refunds $5 back to balance & restores principal reduction
  wdUser.balance = 15.00;
  const restored = restoreWithdrawalPrincipalReductions(wdUser, { principalReductions: reduction.reductions });
  assert.equal(restored.restoredTotal, 5.00);
  assert.equal(syncDepositMiningState(wdUser, baseConfig, now).depositMining.tierId, 'bronze');

  // 3. Idempotent migration cleans legacy multi-tier arrays & reconciles balances without deleting history
  const legacyUser = {
    balance: 10.50,
    lockedBalance: 0,
    totalEarned: 2.50,
    miningEarnings: 0.50,
    activeTiers: [{ id: 'starter' }, { id: 'bronze' }],
    miningPackages: ['starter', 'bronze'],
    deposits: [
      { id: 'DEP-OLD-15', amount: 15, verifiedAmount: 15, status: 'Completed', credited: true, unlocked: true, approvedAt: now - 200 * 3600 * 1000 }
    ],
    depositMining: {
      active: true,
      tierId: 'bronze',
      tiers: [{ id: 'starter' }, { id: 'bronze' }],
      activePrincipal: 15,
      pendingAccrued: 0.12
    },
    rewardHistory: [{ type: 'free_mining', amount: 0.01, claimedAt: now - 3600000 }]
  };

  const mig1 = migrateSingleMiningPackageForUser(legacyUser, baseConfig, now);
  assert.equal(mig1.migrated, true);
  assert.equal(mig1.changed, true);
  assert.equal(mig1.hadLegacyMultiTier, true);
  assert.equal(mig1.nextTierId, 'starter'); // reconciled from remaining $10.50 balance
  assert.equal(legacyUser.depositMining.activePrincipal, 10.50);
  assert.equal(legacyUser.activeTiers, undefined);
  assert.equal(legacyUser.miningPackages, undefined);
  assert.equal(legacyUser.depositMining.tiers, undefined);
  assert.equal(legacyUser.rewardHistory.length, 1);
  assert.equal(legacyUser.totalEarned, 2.50);
  assert.equal(legacyUser.balance, 10.50);

  // Re-running migration is strictly a no-op (idempotent)
  const mig2 = migrateSingleMiningPackageForUser(legacyUser, baseConfig, now + 1000);
  assert.equal(mig2.migrated, false);
  assert.equal(mig2.changed, false);

  // Reconcile helper also checks direct admin debit on locked balance
  const lockedSummary = getUniqueCreditedDeposits([
    { id: 'D1', amount: 15, verifiedAmount: 15, withdrawnPrincipal: 5, status: 'Locked (120h)', credited: true, unlocked: false }
  ]);
  assert.equal(lockedSummary.lockedPrincipal, 10);
  assert.equal(lockedSummary.activePrincipal, 10);
  assert.equal(reconcileDepositPrincipalsWithBalances({ balance: 0, lockedBalance: 2, deposits: [{ id: 'D2', amount: 5, status: 'Locked (120h)', credited: true }] }, { scope: 'locked' }).lockedReduced, 3);
});



