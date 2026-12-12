import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_MINING_TIERS,
  isDepositEligibleForMining,
  matchMiningTier,
  calculateDepositMiningSnapshot,
  syncDepositMiningState
} from './mining.js';

const baseConfig = {
  miningEnabled: true,
  freeMiningReward: 0.01,
  miningTiers: DEFAULT_MINING_TIERS
};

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

  const res = syncDepositMiningState(state, baseConfig, now);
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
    const tier = matchMiningTier(c.amount, DEFAULT_MINING_TIERS);
    assert.ok(tier, `Expected tier for $${c.amount}`);
    assert.equal(tier.id, c.id);
    assert.equal(tier.name, c.name);
    assert.equal(tier.dailyRate, c.rate);

    const snap = calculateDepositMiningSnapshot({
      deposits: [{ id: `DEP-${c.amount}`, amount: c.amount, verifiedAmount: c.amount, status: 'Locked (120h)', credited: true }]
    }, baseConfig, 1790000000000);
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

  const first = syncDepositMiningState(state, baseConfig, t0);
  assert.equal(first.depositMining.activePrincipal, 3.00);
  assert.equal(first.depositMining.dailyReward, 0.075);
  assert.equal(state.depositMining.activatedDepositIds.length, 1);

  // Repeated refreshes immediately after t0 settle nothing
  for (let i = 1; i <= 5; i++) {
    const r = syncDepositMiningState(state, baseConfig, t0 + i * 1000);
    assert.equal(r.settledAmount, 0);
    assert.equal(state.balance, 0.36);
    assert.equal(state.miningEarnings, 0.01);
  }

  // Advance 24 hours: $0.075 accrues -> $0.07 settles cleanly, $0.005 pending
  const day1 = syncDepositMiningState(state, baseConfig, t0 + 86400000);
  assert.equal(day1.settledAmount, 0.07);
  assert.equal(state.balance, 0.43);
  assert.equal(state.miningEarnings, 0.08);
  assert.equal(state.depositMining.pendingAccrued, 0.005);

  // Repeated refreshes right at day 1 settle $0.00 (no duplication!)
  const repeat1 = syncDepositMiningState(state, baseConfig, t0 + 86400000);
  const repeat2 = syncDepositMiningState(state, baseConfig, t0 + 86400500);
  assert.equal(repeat1.settledAmount, 0);
  assert.equal(repeat2.settledAmount, 0);
  assert.equal(state.balance, 0.43);

  // Advance another 24 hours: $0.005 + $0.075 = $0.08 settles cleanly (2 days = $0.15 total)
  const day2 = syncDepositMiningState(state, baseConfig, t0 + 2 * 86400000);
  assert.equal(day2.settledAmount, 0.08);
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

  syncDepositMiningState(state, baseConfig, t0);
  assert.equal(state.depositMining.activePrincipal, 3);
  assert.equal(state.depositMining.dailyReward, 0.075);

  // Simulate 120h unlock
  state.deposits[0].status = 'Completed';
  state.deposits[0].unlocked = true;
  state.lockedBalance = 0;
  state.balance = 3.36;

  const afterUnlock = syncDepositMiningState(state, baseConfig, t0);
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
  const initSync = syncDepositMiningState(state, baseConfig, t0, { accrueOnly: true, activationTime: t0, initialAccrualAnchor: t0 });
  assert.equal(initSync.settledAmount, 0);
  assert.equal(initSync.depositMining.pendingAccrued, 0);
  assert.equal(initSync.depositMining.claimableReward, 0);
  assert.equal(state.balance, 0.26);

  // Immediately claiming at t0 + 60s settles nothing (cannot claim full daily rate before accrual)
  const tooEarlyClaim = syncDepositMiningState(state, baseConfig, t0 + 60000, { forceCommitAccrual: true });
  assert.equal(tooEarlyClaim.settledAmount, 0);
  assert.equal(state.balance, 0.26);

  // Advance 24h via passive accrueOnly poll: accrues $0.075 (claimable $0.07) without mutating balance yet
  const poll24h = syncDepositMiningState(state, baseConfig, t0 + 86400000, { accrueOnly: true });
  assert.equal(poll24h.settledAmount, 0);
  assert.equal(state.balance, 0.26);
  assert.equal(poll24h.depositMining.pendingAccrued, 0.075);
  assert.equal(poll24h.depositMining.claimableReward, 0.07);

  // Claim commits exact whole cents ($0.07) leaving $0.005 pending
  const claim24h = syncDepositMiningState(state, baseConfig, t0 + 86400000, { forceCommitAccrual: true });
  assert.equal(claim24h.settledAmount, 0.07);
  assert.equal(state.balance, 0.33);
  assert.equal(state.depositMining.pendingAccrued, 0.005);
  assert.equal(claim24h.depositMining.claimableReward, 0);

  // Immediate repeat claim settles $0.00
  const repeatClaim = syncDepositMiningState(state, baseConfig, t0 + 86400100, { forceCommitAccrual: true });
  assert.equal(repeatClaim.settledAmount, 0);
  assert.equal(state.balance, 0.33);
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

