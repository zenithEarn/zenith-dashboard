import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import worker, { ReferralGiftCoordinator } from '../worker.js';
import { createDurableObjectNamespace } from './test-do-helper.js';
import {
  DEFAULT_MINING_TIERS,
  FREE_MINING_COOLDOWN_MS,
  isDepositEligibleForMining,
  getEligibleBalanceMiningBreakdown,
  syncDepositMiningState,
  claimUnifiedDailyMining,
  migrateBalanceBasedMiningForUser
} from './mining.js';
import { calculateUserBalances, validateWithdrawalRequestAmount } from './balances.js';
import { NY_CAMPAIGN_DEFAULT_ID, NY_CAMPAIGN_DURATION_MS, NY_CAMPAIGN_BONUS_LOCK_MS } from './new-year-campaign.js';

const baseConfig = {
  miningEnabled: true,
  freeMiningReward: 0.01,
  miningTiers: DEFAULT_MINING_TIERS
};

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
    },
    _dump() {
      return Object.fromEntries(map.entries());
    }
  };
}

function makeAdminEnv(kvInitial = {}) {
  const kv = createMockKV(kvInitial);
  const env = {
    ZENIVORA_KV: kv,
    ADMIN_SECRET: 'test-admin-secret-xyz',
    BOT_TOKEN: '123456:TEST_BOT_TOKEN'
  };
  env.REFERRAL_GIFT_DO = createDurableObjectNamespace(ReferralGiftCoordinator, { env });
  return { env, kv };
}

function makeTelegramInitData(userId, botToken = '123456:TEST_BOT_TOKEN') {
  const authDate = Math.floor(Date.now() / 1000);
  const userJson = JSON.stringify({ id: Number(userId), first_name: 'Tester', username: `u${userId}` });
  const params = new URLSearchParams({ auth_date: String(authDate), user: userJson });
  const dataCheckString = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join('\n');
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const hash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
  params.set('hash', hash);
  return params.toString();
}

test('credited deposit qualifies regardless of Locked/Completed status while pending/rejected/failed/reversed stay excluded', () => {
  assert.equal(isDepositEligibleForMining({ credited: true, status: 'Locked (120h)', amount: 5 }), true);
  assert.equal(isDepositEligibleForMining({ credited: true, status: 'Completed', amount: 5 }), true);
  assert.equal(isDepositEligibleForMining({ credited: true, status: 'Confirmed', amount: 5 }), true);
  assert.equal(isDepositEligibleForMining({ credited: true, status: 'Credited', amount: 5 }), true);
  assert.equal(isDepositEligibleForMining({ credited: true, status: '', amount: 5 }), true);

  assert.equal(isDepositEligibleForMining({ credited: false, status: 'Confirmed', amount: 5 }), false);
  assert.equal(isDepositEligibleForMining({ credited: true, status: 'Pending Review', amount: 5 }), false);
  assert.equal(isDepositEligibleForMining({ credited: true, status: 'Rejected', amount: 5 }), false);
  assert.equal(isDepositEligibleForMining({ credited: true, status: 'Failed', amount: 5 }), false);
  assert.equal(isDepositEligibleForMining({ credited: true, status: 'Refunded', amount: 5 }), false);
  assert.equal(isDepositEligibleForMining({ credited: true, status: 'Reversed', amount: 5 }), false);
  assert.equal(isDepositEligibleForMining({ credited: true, status: 'Completed', reversed: true, amount: 5 }), false);
  assert.equal(isDepositEligibleForMining({ credited: true, status: 'Completed', refunded: true, amount: 5 }), false);
});

test('$5 deposit and $5 admin credit activate Starter ($1.6665/day) and enforce exact 33.33% daily tier progression', () => {
  const now = 1798700000000;

  // $5 deposit (Locked)
  const dep5 = syncDepositMiningState({
    balance: 0,
    lockedBalance: 5,
    deposits: [{ id: 'D5', amount: 5, verifiedAmount: 5, status: 'Locked (120h)', credited: true, approvedAt: now }]
  }, baseConfig, now);
  assert.equal(dep5.depositMining.active, true);
  assert.equal(dep5.depositMining.tierId, 'starter');
  assert.equal(dep5.depositMining.activePrincipal, 5);
  assert.equal(dep5.depositMining.dailyReward, 1.6665);

  // $5 credited deposit with generic 'Confirmed' status (not requiring Locked/Completed)
  const conf5 = syncDepositMiningState({
    balance: 5,
    lockedBalance: 0,
    deposits: [{ id: 'D5-C', amount: 5, verifiedAmount: 5, status: 'Confirmed', credited: true, approvedAt: now }]
  }, baseConfig, now);
  assert.equal(conf5.depositMining.active, true);
  assert.equal(conf5.depositMining.tierId, 'starter');
  assert.equal(conf5.depositMining.dailyReward, 1.6665);

  // Exact tier progression via admin manual main credits
  const cases = [
    { amt: 5, tierId: 'starter', daily: 1.6665 },
    { amt: 10, tierId: 'starter', daily: 3.333 },
    { amt: 15, tierId: 'bronze', daily: 4.9995 },
    { amt: 25, tierId: 'silver', daily: 8.3325 },
    { amt: 50, tierId: 'gold', daily: 16.665 },
    { amt: 100, tierId: 'vip', daily: 33.33 }
  ];
  for (const c of cases) {
    const state = {
      balance: c.amt,
      lockedBalance: 0,
      deposits: [],
      balanceAdjustments: [{ id: `ADJ-${c.amt}`, balanceType: 'main', operation: 'credit', amount: c.amt, reason: 'Admin manual credit', createdAt: now }]
    };
    const res = syncDepositMiningState(state, baseConfig, now);
    assert.equal(res.depositMining.active, true);
    assert.equal(res.depositMining.tierId, c.tierId);
    assert.equal(res.depositMining.activePrincipal, c.amt);
    assert.equal(res.depositMining.balanceAllocatedPrincipal, c.amt);
    assert.equal(res.depositMining.depositAllocatedPrincipal, 0);
    assert.equal(res.depositMining.dailyReward, c.daily);
    assert.equal(state.miningReservedMain, c.amt);
    // Reserved principal MUST NOT be withdrawable while allocated
    const bal = calculateUserBalances(state);
    assert.equal(bal.withdrawableBalance, 0);
    assert.equal(bal.totalBalance, c.amt);
    assert.equal(validateWithdrawalRequestAmount(state, 1, { minWithdrawal: 1 }).error, 'INSUFFICIENT_BALANCE');
  }
});

test('balance-based mining never double-counts combined deposits + admin credits, adjusts on debit, keeps earnings withdrawable, and isolates NY bonus', () => {
  const now = 1798700000000;
  const state = {
    userId: '777001',
    balance: 10,
    lockedBalance: 15,
    totalEarned: 0,
    miningEarnings: 0,
    deposits: [{ id: 'DEP-15', amount: 15, verifiedAmount: 15, status: 'Locked (120h)', credited: true, unlocked: false, approvedAt: now }],
    balanceAdjustments: [{ id: 'ADJ-10', balanceType: 'main', operation: 'credit', amount: 10, reason: 'Manual balance top-up', createdAt: now }],
    campaignBonuses: [{
      id: 'NY2027-BONUS-1',
      campaignId: NY_CAMPAIGN_DEFAULT_ID,
      amount: 15,
      amountMicro: '15000000',
      nonWithdrawable: true,
      grantedAt: now,
      unlockAt: now + NY_CAMPAIGN_BONUS_LOCK_MS,
      unlocked: false,
      status: 'Locked (120h)'
    }],
    lastFreeMiningClaimAt: now,
    nextFreeMiningClaimAt: now + FREE_MINING_COOLDOWN_MS,
    rewardHistory: []
  };

  // $15 deposit + $10 admin credit = $25 Silver ($8.3325/day). NY $15 bonus MUST NOT enter cash principal!
  const first = syncDepositMiningState(state, baseConfig, now, { accrueOnly: true });
  assert.equal(first.depositMining.tierId, 'silver');
  assert.equal(first.depositMining.activePrincipal, 25);
  assert.equal(first.depositMining.depositAllocatedPrincipal, 15);
  assert.equal(first.depositMining.balanceAllocatedPrincipal, 10);
  assert.equal(first.depositMining.dailyReward, 8.3325);
  assert.equal(calculateUserBalances(state).totalBalance, 25);
  assert.equal(calculateUserBalances(state).withdrawableBalance, 0);
  assert.equal(state.campaignBonuses[0].unlocked, false);

  // Repeated refreshes never duplicate principal or re-reserve
  const repeat = syncDepositMiningState(state, baseConfig, now, { accrueOnly: true });
  assert.equal(repeat.changed, false);
  assert.equal(repeat.depositMining.activePrincipal, 25);
  assert.equal(state.miningReservedMain, 10);

  // Advance 24h and claim -> settles in $0.001 increments ($8.332 settled, $0.0005 carryover) + $0.01 Free = $8.342. Earnings remain withdrawable (NOT auto-reserved!).
  const claim = claimUnifiedDailyMining(state, baseConfig, now + FREE_MINING_COOLDOWN_MS);
  assert.equal(claim.ok, true);
  assert.equal(claim.depositClaimed, 8.332);
  assert.equal(claim.freeClaimed, 0.01);
  assert.equal(claim.reward, 8.342);
  assert.equal(state.miningReservedMain, 10);
  assert.equal(claim.withdrawableBalance, 8.342);
  assert.equal(claim.totalBalance, 33.342);
  assert.equal(claim.depositMining.activePrincipal, 25);
  assert.equal(claim.depositMining.pendingAccrued, 0.0005);

  // Admin debits $6 from main balance ($18.342 -> $12.342) -> reserved stays $10 (earnings absorbed); debit $8 more ($4.342) -> reserved shrinks to $4.342
  state.balance = 4.342;
  const afterDebit = syncDepositMiningState(state, baseConfig, now + FREE_MINING_COOLDOWN_MS + 1000, { accrueOnly: true });
  assert.equal(state.miningReservedMain, 4.342);
  assert.equal(afterDebit.depositMining.activePrincipal, 19.342);
  assert.equal(afterDebit.depositMining.tierId, 'bronze');
  assert.equal(calculateUserBalances(state).withdrawableBalance, 0);
});

test('Worker DO integration: admin manual credit activates mining immediately, blocks withdrawal of reserved principal, and resumable migration is idempotent', async () => {
  const { env, kv } = makeAdminEnv();
  const uid = '888001';
  const legacyUid = '888002';
  const now = Date.now();
  const activeCfg = {
    maintenanceMode: false,
    minDeposit: 3,
    minWithdrawal: 1,
    withdrawalFee: 0,
    miningEnabled: true,
    freeMiningReward: 0.01,
    miningTiers: DEFAULT_MINING_TIERS,
    newYearCampaign: {
      enabled: true,
      campaignId: NY_CAMPAIGN_DEFAULT_ID,
      activatedAt: now - 3600000,
      endsAt: now - 3600000 + NY_CAMPAIGN_DURATION_MS
    }
  };
  await kv.put('zenivora:config:app', JSON.stringify(activeCfg));
  await kv.put('zenivora:users:index', JSON.stringify([uid, legacyUid]));
  await kv.put(`zenivora:user:${uid}`, JSON.stringify({
    userId: uid,
    balance: 0,
    lockedBalance: 0,
    deposits: [],
    balanceAdjustments: []
  }));
  // Legacy user with pre-existing unallocated $25 admin credit and $15 campaign bonus
  await kv.put(`zenivora:user:${legacyUid}`, JSON.stringify({
    userId: legacyUid,
    balance: 25,
    lockedBalance: 0,
    deposits: [],
    balanceAdjustments: [{ id: 'LEGACY-ADJ-25', balanceType: 'main', operation: 'credit', amount: 25, reason: 'Legacy manual credit', createdAt: now - 86400000 }],
    campaignBonuses: [{
      id: 'NY2027-BONUS-LEGACY',
      campaignId: NY_CAMPAIGN_DEFAULT_ID,
      amount: 15,
      amountMicro: '15000000',
      nonWithdrawable: true,
      grantedAt: now - 10000,
      unlockAt: now - 10000 + NY_CAMPAIGN_BONUS_LOCK_MS,
      unlocked: false,
      status: 'Locked (120h)'
    }],
    rewardHistory: [{ id: 'RH-1', type: 'free_mining', amount: 0.01, claimedAt: now - 7200000 }]
  }));

  // 1. Admin credits $5 to main on user 888001 -> Starter immediately active & reserved
  const creditReq = new Request('https://worker.test/api/admin/users/balance', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-secret': env.ADMIN_SECRET },
    body: JSON.stringify({ userId: uid, balanceType: 'main', operation: 'credit', amount: 5, reason: 'Manual credit test', idempotencyKey: 'idem-5-test' })
  });
  const creditRes = await worker.fetch(creditReq, env);
  const creditData = await creditRes.json();
  assert.equal(creditRes.status, 200);
  assert.equal(creditData.ok, true);
  assert.equal(creditData.user.depositMining.active, true);
  assert.equal(creditData.user.depositMining.tierId, 'starter');
  assert.equal(creditData.user.depositMining.activePrincipal, 5);
  assert.equal(creditData.user.depositMining.dailyReward, 1.6665);
  assert.equal(creditData.user.miningReservedMain, 5);
  assert.equal(creditData.user.withdrawableBalance, 0);
  assert.equal(creditData.user.totalBalance, 5);

  // Also ensure concurrent admin credits on same user never drop or double-allocate principal
  const [c1, c2] = await Promise.all([
    worker.fetch(new Request('https://worker.test/api/admin/users/balance', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-secret': env.ADMIN_SECRET },
      body: JSON.stringify({ userId: uid, balanceType: 'main', operation: 'credit', amount: 5, reason: 'Concurrent topup 1', idempotencyKey: 'idem-c1' })
    }), env).then(r => r.json()),
    worker.fetch(new Request('https://worker.test/api/admin/users/balance', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-secret': env.ADMIN_SECRET },
      body: JSON.stringify({ userId: uid, balanceType: 'main', operation: 'credit', amount: 5, reason: 'Concurrent topup 2', idempotencyKey: 'idem-c2' })
    }), env).then(r => r.json())
  ]);
  assert.equal(c1.ok, true);
  assert.equal(c2.ok, true);
  const maxPrincipal = Math.max(c1.user.depositMining.activePrincipal, c2.user.depositMining.activePrincipal);
  assert.equal(maxPrincipal, 15);
  const maxTier = c1.user.depositMining.activePrincipal === 15 ? c1.user.depositMining : c2.user.depositMining;
  assert.equal(maxTier.tierId, 'bronze');
  assert.equal(maxTier.dailyReward, 4.9995);

  // 2. Verify mining status persists after reload & reserved principal stays unwithdrawable
  const statusReq = new Request(`https://worker.test/api/mining/free/status?userId=${uid}`, {
    headers: { 'X-Telegram-Init-Data': makeTelegramInitData(uid) }
  });
  const statusRes = await worker.fetch(statusReq, env);
  const statusData = await statusRes.json();
  assert.equal(statusRes.status, 200);
  assert.equal(statusData.withdrawableBalance, 0);
  assert.equal(statusData.totalBalance, 15);
  assert.equal(statusData.depositMining.tierId, 'bronze');
  const cfgAfterRes = await worker.fetch(new Request('https://worker.test/api/app/config'), env);
  const cfgAfterData = await cfgAfterRes.json();
  assert.equal(cfgAfterRes.status, 200);
  assert.equal(cfgAfterData.newYearCampaign.activatedAt, activeCfg.newYearCampaign.activatedAt);

  // 3. Dry-run migration sees legacyUid ($25 Silver) without mutating KV
  const dryRes = await worker.fetch(new Request('https://worker.test/api/admin/mining/reconcile-balances', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-secret': env.ADMIN_SECRET },
    body: JSON.stringify({ dryRun: true, cursor: 0, limit: 1 })
  }), env).then(r => r.json());
  assert.equal(dryRes.ok, true);
  assert.equal(dryRes.processed, 1);
  assert.equal(dryRes.nextCursor, 1);

  const legacyBefore = JSON.parse(await kv.get(`zenivora:user:${legacyUid}`));
  assert.equal(legacyBefore.miningReservedMain || 0, 0);

  // 4. Execute live resumable migration on legacyUid -> allocates $25 Silver, skips NY bonus, preserves history
  const mig1 = await worker.fetch(new Request('https://worker.test/api/admin/mining/reconcile-balances', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-secret': env.ADMIN_SECRET },
    body: JSON.stringify({ dryRun: false, userId: legacyUid })
  }), env).then(r => r.json());
  assert.equal(mig1.ok, true);
  assert.equal(mig1.migratedCount, 1);
  assert.equal(mig1.details[0].nextTierId, 'silver');
  assert.equal(mig1.details[0].balanceAllocatedPrincipal, 25);

  const legacyAfter = JSON.parse(await kv.get(`zenivora:user:${legacyUid}`));
  assert.equal(legacyAfter.miningReservedMain, 25);
  assert.equal(legacyAfter.rewardHistory.length, 1);
  assert.equal(legacyAfter.campaignBonuses[0].unlocked, false);
  assert.equal(calculateUserBalances(legacyAfter).withdrawableBalance, 0);

  // 5. Second migration run is strictly idempotent (no-op)
  const mig2 = await worker.fetch(new Request('https://worker.test/api/admin/mining/reconcile-balances', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-secret': env.ADMIN_SECRET },
    body: JSON.stringify({ dryRun: false, userId: legacyUid })
  }), env).then(r => r.json());
  assert.equal(mig2.ok, true);
  assert.equal(mig2.migratedCount, 0);
  assert.equal(mig2.skippedCount, 1);

  // 6. Breakdown confirms zero non-deposit allocation for earnings-only users
  const earnOnly = getEligibleBalanceMiningBreakdown({
    balance: 20,
    lockedBalance: 0,
    totalEarned: 20,
    deposits: [],
    balanceAdjustments: [],
    rewardHistory: [{ type: 'gift_pack', amount: 20 }]
  });
  assert.equal(earnOnly.activePrincipal, 0);
  assert.equal(earnOnly.balanceAllocatedPrincipal, 0);

  // 7. Helper directly confirms second migrateBalanceBasedMiningForUser is strict no-op
  const directMig = migrateBalanceBasedMiningForUser(legacyAfter, activeCfg, now + 5000);
  assert.equal(directMig.migrated, false);
  assert.equal(directMig.changed, false);
});

test('all five tier threshold boundaries, upgrades, and downgrades calculate exact 33.33% daily earnings', () => {
  const now = 1798700000000;
  const boundaries = [
    { amt: 2.99, active: false, tierId: null },
    { amt: 3.00, active: true, tierId: 'starter' },
    { amt: 5.00, active: true, tierId: 'starter', daily: 1.6665 },
    { amt: 14.99, active: true, tierId: 'starter' },
    { amt: 15.00, active: true, tierId: 'bronze', daily: 4.9995 },
    { amt: 24.99, active: true, tierId: 'bronze' },
    { amt: 25.00, active: true, tierId: 'silver', daily: 8.3325 },
    { amt: 49.99, active: true, tierId: 'silver' },
    { amt: 50.00, active: true, tierId: 'gold', daily: 16.665 },
    { amt: 99.99, active: true, tierId: 'gold' },
    { amt: 100.00, active: true, tierId: 'vip', daily: 33.33 },
    { amt: 250.00, active: true, tierId: 'vip', daily: 83.325 }
  ];

  for (const b of boundaries) {
    const st = {
      balance: b.amt,
      lockedBalance: 0,
      deposits: [],
      balanceAdjustments: [{ id: `BND-${b.amt}`, balanceType: 'main', operation: 'credit', amount: b.amt, reason: 'Admin principal credit', createdAt: now }]
    };
    const res = syncDepositMiningState(st, baseConfig, now, { accrueOnly: true });
    assert.equal(res.depositMining.active, b.active, `amount=${b.amt}`);
    assert.equal(res.depositMining.tierId, b.tierId, `amount=${b.amt}`);
    if (b.daily !== undefined) {
      assert.equal(res.depositMining.dailyReward, b.daily, `amount=${b.amt}`);
    }
    if (b.active) {
      assert.equal(calculateUserBalances(st).withdrawableBalance, 0, `amount=${b.amt} must stay reserved`);
    }
  }

  // Upgrade progression: $5 (Starter) -> +$10 ($15 Bronze) -> +$10 ($25 Silver) -> +$25 ($50 Gold) -> +$50 ($100 VIP)
  const prog = { balance: 5, lockedBalance: 0, deposits: [], balanceAdjustments: [{ id: 'P1', balanceType: 'main', operation: 'credit', amount: 5, reason: 'Credit 1', createdAt: now }] };
  assert.equal(syncDepositMiningState(prog, baseConfig, now, { accrueOnly: true }).depositMining.tierId, 'starter');

  prog.balance = 15;
  prog.balanceAdjustments.push({ id: 'P2', balanceType: 'main', operation: 'credit', amount: 10, reason: 'Credit 2', createdAt: now + 1 });
  assert.equal(syncDepositMiningState(prog, baseConfig, now + 1, { accrueOnly: true }).depositMining.tierId, 'bronze');

  prog.balance = 25;
  prog.balanceAdjustments.push({ id: 'P3', balanceType: 'main', operation: 'credit', amount: 10, reason: 'Credit 3', createdAt: now + 2 });
  assert.equal(syncDepositMiningState(prog, baseConfig, now + 2, { accrueOnly: true }).depositMining.tierId, 'silver');

  prog.balance = 50;
  prog.balanceAdjustments.push({ id: 'P4', balanceType: 'main', operation: 'credit', amount: 25, reason: 'Credit 4', createdAt: now + 3 });
  assert.equal(syncDepositMiningState(prog, baseConfig, now + 3, { accrueOnly: true }).depositMining.tierId, 'gold');

  prog.balance = 100;
  prog.balanceAdjustments.push({ id: 'P5', balanceType: 'main', operation: 'credit', amount: 50, reason: 'Credit 5', createdAt: now + 4 });
  assert.equal(syncDepositMiningState(prog, baseConfig, now + 4, { accrueOnly: true }).depositMining.tierId, 'vip');

  // Downgrade progression: $100 -> $40 (Silver) -> $16 (Bronze) -> $8 (Starter) -> $2 (Inactive)
  prog.balance = 40;
  assert.equal(syncDepositMiningState(prog, baseConfig, now + 5, { accrueOnly: true }).depositMining.tierId, 'silver');
  assert.equal(prog.miningReservedMain, 40);

  prog.balance = 16;
  assert.equal(syncDepositMiningState(prog, baseConfig, now + 6, { accrueOnly: true }).depositMining.tierId, 'bronze');
  assert.equal(prog.miningReservedMain, 16);

  prog.balance = 8;
  assert.equal(syncDepositMiningState(prog, baseConfig, now + 7, { accrueOnly: true }).depositMining.tierId, 'starter');
  assert.equal(prog.miningReservedMain, 8);

  prog.balance = 2;
  const down = syncDepositMiningState(prog, baseConfig, now + 8, { accrueOnly: true });
  assert.equal(down.depositMining.active, false);
  assert.equal(down.depositMining.tierId, null);
  assert.equal(prog.miningReservedMain, 2);
});

test('non-eligible credits, duplicate idempotencyKeys, and >200 historical adjustments never double-count or activate mining', () => {
  const now = 1798700000000;
  // Non-eligible credits remain strictly excluded from mining allocation
  const excludedState = {
    balance: 120,
    lockedBalance: 0,
    deposits: [],
    balanceAdjustments: [
      { id: 'EX-1', balanceType: 'main', operation: 'credit', amount: 20, source: 'referral_reward', reason: 'Referral bonus', createdAt: now },
      { id: 'EX-2', balanceType: 'main', operation: 'credit', amount: 20, isReferralReward: true, reason: 'Manual ref payout', createdAt: now + 1 },
      { id: 'EX-3', balanceType: 'main', operation: 'credit', amount: 20, source: 'campaign_bonus', reason: 'Promo adjustment', createdAt: now + 2 },
      { id: 'EX-4', balanceType: 'main', operation: 'credit', amount: 20, source: 'gift_pack', reason: 'Gift credit', createdAt: now + 3 },
      { id: 'EX-5', balanceType: 'main', operation: 'credit', amount: 20, excludeFromMining: true, reason: 'Excluded manual credit', createdAt: now + 4 },
      { id: 'EX-6', balanceType: 'main', operation: 'credit', amount: 20, isBonus: true, reason: 'Bonus principal adjustment', createdAt: now + 5 }
    ]
  };
  const exRes = syncDepositMiningState(excludedState, baseConfig, now + 10, { accrueOnly: true });
  assert.equal(exRes.depositMining.active, false);
  assert.equal(exRes.depositMining.activePrincipal, 0);
  assert.equal(excludedState.miningReservedMain || 0, 0);
  assert.equal(calculateUserBalances(excludedState).withdrawableBalance, 120);

  // Duplicate adjustment records sharing the same idempotencyKey are counted only ONCE
  const dupState = {
    balance: 30,
    lockedBalance: 0,
    deposits: [],
    balanceAdjustments: [
      { id: 'DUP-A', idempotencyKey: 'same-idem-key', balanceType: 'main', operation: 'credit', amount: 10, reason: 'Admin credit', createdAt: now },
      { id: 'DUP-B', idempotencyKey: 'same-idem-key', balanceType: 'main', operation: 'credit', amount: 10, reason: 'Admin credit', createdAt: now + 1 }
    ]
  };
  const dupRes = syncDepositMiningState(dupState, baseConfig, now + 2, { accrueOnly: true });
  assert.equal(dupRes.depositMining.activePrincipal, 10);
  assert.equal(dupState.miningReservedMain, 10);
  assert.equal(calculateUserBalances(dupState).withdrawableBalance, 20);

  // >200 historical adjustments do not drop old processed IDs (up to 1000 cap)
  const manyAdj = Array.from({ length: 220 }, (_, i) => ({
    id: `M-${i}`,
    balanceType: 'main',
    operation: 'credit',
    amount: 0.1,
    reason: 'Micro top-up',
    createdAt: now + i
  }));
  const manyState = { balance: 25, lockedBalance: 0, deposits: [], balanceAdjustments: manyAdj };
  const firstMany = syncDepositMiningState(manyState, baseConfig, now + 300, { accrueOnly: true });
  assert.equal(firstMany.depositMining.activePrincipal, 22);
  const secondMany = syncDepositMiningState(manyState, baseConfig, now + 301, { accrueOnly: true });
  assert.equal(secondMany.changed, false);
  assert.equal(secondMany.depositMining.activePrincipal, 22);
  assert.equal(manyState.miningReservedMain, 22);
});

test('Worker DO rejects duplicate admin credit replay, keeps excludeFromMining unallocated, and leaves NY2027 broadcast dormant', async () => {
  const { env, kv } = makeAdminEnv();
  const uid = '888099';
  await kv.put('zenivora:config:app', JSON.stringify({
    maintenanceMode: false,
    minDeposit: 3,
    minWithdrawal: 1,
    withdrawalFee: 0,
    miningEnabled: true,
    freeMiningReward: 0.01,
    miningTiers: DEFAULT_MINING_TIERS
  }));
  await kv.put(`zenivora:user:${uid}`, JSON.stringify({ userId: uid, balance: 0, lockedBalance: 0, deposits: [], balanceAdjustments: [] }));

  // First credit ($5 eligible) -> Starter active
  const r1 = await worker.fetch(new Request('https://worker.test/api/admin/users/balance', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-secret': env.ADMIN_SECRET },
    body: JSON.stringify({ userId: uid, balanceType: 'main', operation: 'credit', amount: 5, reason: 'Eligible topup', idempotencyKey: 'dup-check-1' })
  }), env).then(r => r.json());
  assert.equal(r1.ok, true);
  assert.equal(r1.duplicate, undefined);
  assert.equal(r1.user.depositMining.tierId, 'starter');
  assert.equal(r1.user.depositMining.activePrincipal, 5);

  // Replay with same idempotencyKey -> returns duplicate=true without adding balance or double-allocating
  const r2 = await worker.fetch(new Request('https://worker.test/api/admin/users/balance', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-secret': env.ADMIN_SECRET },
    body: JSON.stringify({ userId: uid, balanceType: 'main', operation: 'credit', amount: 5, reason: 'Eligible topup', idempotencyKey: 'dup-check-1' })
  }), env).then(r => r.json());
  assert.equal(r2.ok, true);
  assert.equal(r2.duplicate, true);
  assert.equal(r2.user.balance, 5);
  assert.equal(r2.user.depositMining.activePrincipal, 5);

  // Excluded credit ($10 with excludeFromMining: true) adds withdrawable cash without inflating mining principal
  const r3 = await worker.fetch(new Request('https://worker.test/api/admin/users/balance', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-secret': env.ADMIN_SECRET },
    body: JSON.stringify({ userId: uid, balanceType: 'main', operation: 'credit', amount: 10, reason: 'Manual refund payout', excludeFromMining: true, source: 'referral_reward', idempotencyKey: 'ex-check-1' })
  }), env).then(r => r.json());
  assert.equal(r3.ok, true);
  assert.equal(r3.user.totalBalance, 15);
  assert.equal(r3.user.withdrawableBalance, 10);
  assert.equal(r3.user.depositMining.activePrincipal, 5);
  assert.equal(r3.user.depositMining.tierId, 'starter');

  // Verify NY 2027 broadcast remains strictly dormant/idle
  const bcRes = await worker.fetch(new Request('https://worker.test/api/admin/broadcast/ny2027/status', {
    headers: { 'x-admin-secret': env.ADMIN_SECRET }
  }), env).then(r => r.json());
  assert.equal(bcRes.ok, true);
  assert.equal(bcRes.broadcast.status, 'idle');
  assert.equal(bcRes.broadcast.authorized, false);
});

