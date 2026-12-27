import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {
  roundUsd,
  roundBalanceUsd,
  toMicroUsd,
  fromMicroUsd,
  addBalanceUsd,
  validateWithdrawalRequestAmount
} from './balances.js';
import {
  FREE_MINING_COOLDOWN_MS,
  roundMiningRate,
  roundMiningSettlement,
  calculateFreeMiningAccrual,
  calculateDepositMiningSnapshot,
  syncDepositMiningState,
  claimUnifiedDailyMining
} from './mining.js';
import worker, { ReferralGiftCoordinator } from '../worker.js';
import { createDurableObjectNamespace } from './test-do-helper.js';

const MS_DAY = FREE_MINING_COOLDOWN_MS;

function createMemoryKV(seed = {}) {
  const store = new Map(
    Object.entries(seed).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)])
  );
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
      await Promise.resolve();
      store.set(key, typeof value === 'string' ? value : JSON.stringify(value));
    },
    async delete(key) {
      await Promise.resolve();
      store.delete(key);
    },
    async list({ prefix = '' } = {}) {
      const keys = Array.from(store.keys()).filter((k) => k.startsWith(prefix)).map((name) => ({ name }));
      return { keys, list_complete: true, cursor: '' };
    }
  };
}

function makePromoConfig(overrides = {}) {
  return {
    maintenanceMode: false,
    miningEnabled: true,
    freeMiningReward: 0.01,
    miningTiers: [
      { id: 'starter', name: 'Starter', minAmount: 3, maxAmount: 14.99, dailyRate: 33.33, enabled: true },
      { id: 'bronze', name: 'Bronze', minAmount: 15, maxAmount: 24.99, dailyRate: 33.33, enabled: true },
      { id: 'silver', name: 'Silver', minAmount: 25, maxAmount: 49.99, dailyRate: 33.33, enabled: true }
    ],
    referralCommissionLevels: { 1: 5, 2: 3, 3: 2, 4: 1, 5: 1 },
    ...overrides
  };
}

function makeDepositorState(userId, amount, now, overrides = {}) {
  const lastClaim = now - MS_DAY;
  return {
    userId: String(userId),
    username: `user_${userId}`,
    firstName: `User ${userId}`,
    status: 'active',
    miningDisabled: false,
    balance: 0,
    lockedBalance: amount,
    reservedBalance: 0,
    totalEarned: 0,
    miningEarnings: 0,
    miningPower: amount * 10,
    referralEarnings: 0,
    lastFreeMiningClaimAt: lastClaim,
    nextFreeMiningClaimAt: now,
    deposits: [
      {
        id: `DEP-${userId}-1`,
        txid: `0xdep${userId}`,
        amount,
        verifiedAmount: amount,
        status: 'Locked (120h)',
        credited: true,
        unlocked: false,
        approvedAt: lastClaim,
        unlockAt: lastClaim + 120 * 3600 * 1000
      }
    ],
    depositMining: {
      active: true,
      tierId: amount >= 15 ? 'bronze' : 'starter',
      tierName: amount >= 15 ? 'Bronze' : 'Starter',
      dailyRate: 33.33,
      activePrincipal: amount,
      activatedAt: lastClaim,
      lastAccruedAt: lastClaim,
      pendingAccrued: 0,
      pendingAccruedRem: 0,
      totalEarned: 0,
      activatedDepositIds: [`DEP-${userId}-1`]
    },
    withdrawals: [],
    rewardHistory: [],
    referralData: {
      referredBy: null,
      referrals: [],
      verified: true,
      status: 'verified',
      mandatoryTasks: { channel: { joined: true }, group: { joined: true } }
    },
    ...overrides
  };
}

function extractFunctionBody(html, marker) {
  const start = html.indexOf(marker);
  assert.notEqual(start, -1, `Could not find ${marker} in index.html`);
  const parenStart = html.indexOf('(', start);
  let pDepth = 0;
  let paramsEnd = -1;
  for (let i = parenStart; i < html.length; i++) {
    if (html[i] === '(') pDepth++;
    else if (html[i] === ')') {
      pDepth--;
      if (pDepth === 0) {
        paramsEnd = i;
        break;
      }
    }
  }
  assert.notEqual(paramsEnd, -1, `Unclosed parameter list for ${marker}`);
  const braceStart = html.indexOf('{', paramsEnd);
  let depth = 0;
  for (let i = braceStart; i < html.length; i++) {
    if (html[i] === '{') depth++;
    else if (html[i] === '}') {
      depth--;
      if (depth === 0) return html.slice(start, i + 1);
    }
  }
  throw new Error(`Unclosed function ${marker}`);
}

function extractFunctionSource(html, fnName) {
  return extractFunctionBody(html, `function ${fnName}(`);
}

function extractAsyncFunctionSource(html, fnName) {
  return extractFunctionBody(html, `async function ${fnName}(`);
}

test('1. Displayed $1.00 claimable reward credits exactly $1.00 (and partial cycle reproduces exact $0.569)', () => {
  const now = 1_750_000_000_000;
  // Exact $1.00 claimable case: $0.01 free + $0.99 deposit ($3 * 33% = $0.99)
  const cfgExact = makePromoConfig({
    miningTiers: [{ id: 'starter', name: 'Starter', minAmount: 3, maxAmount: 14.99, dailyRate: 33.0, enabled: true }]
  });
  const stateExact = makeDepositorState('1001', 3, now);
  stateExact.depositMining.dailyRate = 33.0;
  const preSnapExact = calculateDepositMiningSnapshot(stateExact, cfgExact, now);
  assert.equal(preSnapExact.miningSummary.totalClaimableReward, 1.0);
  assert.equal(preSnapExact.miningSummary.freeClaimableReward, 0.01);
  assert.equal(preSnapExact.miningSummary.depositClaimableReward, 0.99);
  assert.equal(preSnapExact.miningSummary.depositIsPartialCycle, false);

  const claimExact = claimUnifiedDailyMining(stateExact, cfgExact, now);
  assert.equal(claimExact.ok, true);
  assert.equal(claimExact.claimed, true);
  assert.equal(claimExact.reward, 1.0);
  assert.equal(claimExact.balanceAfter - claimExact.balanceBefore, 1.0);
  assert.equal(claimExact.rewardBreakdown.isPartialCycle, false);

  // Mid-cycle deposit (13.44h accrued before free timer hit 00:00:00) at 33.33% reproduces ~$0.57 ($0.569)
  const cfgPromo = makePromoConfig();
  const partialElapsedMs = Math.round(13.44 * 3600 * 1000);
  const statePartial = makeDepositorState('1002', 3, now);
  statePartial.depositMining.lastAccruedAt = now - partialElapsedMs;
  statePartial.depositMining.activatedAt = now - partialElapsedMs;
  statePartial.deposits[0].approvedAt = now - partialElapsedMs;

  const preSnapPartial = calculateDepositMiningSnapshot(statePartial, cfgPromo, now);
  assert.equal(preSnapPartial.miningSummary.depositIsPartialCycle, true);
  assert.equal(preSnapPartial.miningSummary.freeClaimableReward, 0.01);
  assert.equal(preSnapPartial.miningSummary.depositClaimableReward, 0.559);
  assert.equal(preSnapPartial.miningSummary.totalClaimableReward, 0.569);

  const claimPartial = claimUnifiedDailyMining(statePartial, cfgPromo, now);
  assert.equal(claimPartial.ok, true);
  assert.equal(claimPartial.reward, preSnapPartial.miningSummary.totalClaimableReward);
  assert.equal(claimPartial.reward, 0.569);
  assert.equal(claimPartial.freeClaimed, 0.01);
  assert.equal(claimPartial.depositClaimed, 0.559);
  assert.equal(claimPartial.rewardBreakdown.isPartialCycle, true);
  assert.equal(roundBalanceUsd(claimPartial.balanceAfter - claimPartial.balanceBefore), 0.569);
});

test('2. Free mining reward calculation guarantees exact $0.01 on completed 24h cycle', () => {
  const now = 1_750_000_000_000;
  const cfg = makePromoConfig({ freeMiningReward: 0.01 });

  const day1 = calculateFreeMiningAccrual({ userId: '2001' }, cfg, now);
  assert.equal(day1.eligible, true);
  assert.equal(day1.canClaim, true);
  assert.equal(day1.claimable, 0.01);

  const fullCycle = calculateFreeMiningAccrual(
    { userId: '2001', lastFreeMiningClaimAt: now - MS_DAY, nextFreeMiningClaimAt: now },
    cfg,
    now
  );
  assert.equal(fullCycle.claimable, 0.01);
  assert.equal(fullCycle.accrued, 0.01);

  // Mid-cooldown cannot claim
  const halfCycle = calculateFreeMiningAccrual(
    { userId: '2001', lastFreeMiningClaimAt: now - MS_DAY / 2, nextFreeMiningClaimAt: now + MS_DAY / 2 },
    cfg,
    now
  );
  assert.equal(halfCycle.eligible, false);
  assert.equal(halfCycle.claimable, 0);
  assert.equal(halfCycle.accrued, 0.005);
});

test('3. Deposit mining reward calculation uses exact micro-USD rates ($3, $15, $14.99)', () => {
  const now = 1_750_000_000_000;
  const cfgPromo = makePromoConfig();

  const dep3 = calculateDepositMiningSnapshot(makeDepositorState('3001', 3, now), cfgPromo, now);
  assert.equal(dep3.depositMining.dailyReward, 0.9999);
  assert.equal(dep3.miningSummary.depositClaimableReward, 0.999);

  const dep15 = calculateDepositMiningSnapshot(makeDepositorState('3002', 15, now), cfgPromo, now);
  assert.equal(dep15.depositMining.dailyReward, 4.9995);
  assert.equal(dep15.miningSummary.depositClaimableReward, 4.999);

  const cfgDefault = {
    miningEnabled: true,
    freeMiningReward: 0.01,
    miningTiers: [{ id: 'starter', name: 'Starter', minAmount: 3, maxAmount: 14.99, dailyRate: 2.5, enabled: true }]
  };
  const dep1499 = makeDepositorState('3003', 14.99, now);
  dep1499.depositMining.dailyRate = 2.5;
  const snap1499 = calculateDepositMiningSnapshot(dep1499, cfgDefault, now);
  assert.equal(snap1499.depositMining.dailyReward, 0.37475);
  assert.equal(snap1499.miningSummary.depositClaimableReward, 0.374);
});

test('4. Combined free + deposit reward matches addBalanceUsd exactly', () => {
  const now = 1_750_000_000_000;
  const cfg = makePromoConfig();
  const state = makeDepositorState('4001', 3, now, { balance: 1.2345 });
  const snap = calculateDepositMiningSnapshot(state, cfg, now);
  assert.equal(snap.miningSummary.combinedDailyReward, 1.0099);
  assert.equal(snap.miningSummary.totalClaimableReward, addBalanceUsd(0.01, 0.999));
  assert.equal(snap.miningSummary.totalClaimableReward, 1.009);

  const res = claimUnifiedDailyMining(state, cfg, now);
  assert.equal(res.ok, true);
  assert.equal(res.freeClaimed, 0.01);
  assert.equal(res.depositClaimed, 0.999);
  assert.equal(res.reward, 1.009);
  assert.equal(res.balanceBefore, 1.2345);
  assert.equal(res.balanceAfter, addBalanceUsd(1.2345, 1.009));
  assert.equal(res.balanceAfter, 2.2435);
  assert.equal(res.rewardBreakdown.depositPendingCarryover, 0.0009);
});

test('5. Precision & zero-drift: 5,760 x 15s accrueOnly polls equal exact $0.9999; 10 full days equal $10.099', () => {
  const start = 1_750_000_000_000;
  const cfg = makePromoConfig();
  const statePolls = makeDepositorState('5001', 3, start + MS_DAY);
  statePolls.depositMining.lastAccruedAt = start;
  statePolls.depositMining.pendingAccrued = 0;
  statePolls.depositMining.pendingAccruedRem = 0;

  let cursor = start;
  for (let i = 0; i < 5760; i++) {
    cursor += 15 * 1000;
    syncDepositMiningState(statePolls, cfg, cursor, { accrueOnly: true });
  }
  assert.equal(cursor - start, MS_DAY);
  assert.equal(toMicroUsd(statePolls.depositMining.pendingAccrued), 999900n);
  assert.equal(statePolls.depositMining.pendingAccrued, 0.9999);
  assert.equal(statePolls.depositMining.pendingAccruedRem, 0);

  // 10 consecutive full days carry-over check ($0.9999 + $0.01 = $1.0099/day * 10 = $10.099 exact)
  const state10 = makeDepositorState('5002', 3, start + MS_DAY);
  let t = start;
  let totalCredited = 0;
  for (let day = 1; day <= 10; day++) {
    t += MS_DAY;
    const res = claimUnifiedDailyMining(state10, cfg, t);
    assert.equal(res.ok, true, `Day ${day} claim failed`);
    totalCredited = addBalanceUsd(totalCredited, res.reward);
  }
  assert.equal(totalCredited, 10.099);
  assert.equal(roundBalanceUsd(state10.balance), 10.099);
  assert.equal(roundMiningRate(state10.depositMining.pendingAccrued), 0);
  assert.equal(state10.depositMining.pendingAccruedRem, 0);
  assert.equal(fromMicroUsd(toMicroUsd(roundUsd(1.005))), 1.01);
  assert.equal(roundMiningSettlement(0.0375), 0.037);
});

test('6. Repeated claim request returns 429 COOLDOWN_ACTIVE with zero duplicate credit', () => {
  const now = 1_750_000_000_000;
  const cfg = makePromoConfig();
  const state = makeDepositorState('6001', 3, now);

  const first = claimUnifiedDailyMining(state, cfg, now);
  assert.equal(first.ok, true);
  assert.equal(first.balanceAfter, 1.009);

  const second = claimUnifiedDailyMining(state, cfg, now + 5000);
  assert.equal(second.ok, false);
  assert.equal(second.statusCode, 429);
  assert.equal(second.error, 'COOLDOWN_ACTIVE');
  assert.equal(second.claimed, false);
  assert.equal(second.freeClaimed, 0);
  assert.equal(second.depositClaimed, 0);
  assert.equal(second.balance, 1.009);
  assert.equal(state.balance, 1.009);
});

test('7 & 8. Concurrent DO claims credit exactly once; interrupted response retry returns 429 with authoritative balance; persistFn throw rolls back', async () => {
  const now = Date.now();
  const userId = '7001';
  const cfg = makePromoConfig();
  const initial = makeDepositorState(userId, 3, now, { balance: 2.5 });
  const kv = createMemoryKV({
    'zenivora:config:app': cfg,
    [`zenivora:user:${userId}`]: initial
  });
  const doNs = createDurableObjectNamespace(ReferralGiftCoordinator);
  const env = { ZENIVORA_KV: kv, REFERRAL_GIFT_DO: doNs };
  doNs.bindEnv(env);

  const stub = doNs.get(doNs.idFromName(`user:${userId}`));
  const fireClaim = () =>
    stub.fetch(new Request('https://internal/user/mining-claim', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId, now })
    })).then(async (r) => ({ status: r.status, data: await r.json() }));

  // 10 concurrent claims -> exactly 1 success, 9 cooldown rejections
  const results = await Promise.all(Array.from({ length: 10 }, () => fireClaim()));
  const successes = results.filter((r) => r.status === 200 && r.data.claimed === true);
  const cooldowns = results.filter((r) => r.status === 429 && r.data.error === 'COOLDOWN_ACTIVE');
  assert.equal(successes.length, 1);
  assert.equal(cooldowns.length, 9);
  assert.equal(successes[0].data.reward, 1.009);
  assert.equal(successes[0].data.balanceBefore, 2.5);
  assert.equal(successes[0].data.balanceAfter, 3.509);
  assert.equal(successes[0].data.rewardBreakdown.depositClaimed, 0.999);

  // Interrupted response retry -> returns authoritative updated balance, no duplicate credit
  const retry = await fireClaim();
  assert.equal(retry.status, 429);
  assert.equal(retry.data.error, 'COOLDOWN_ACTIVE');
  assert.equal(retry.data.balance, 3.509);

  // Direct persistFn failure rollback check
  const rollbackState = makeDepositorState('7002', 3, now, { balance: 1.0 });
  assert.throws(() => {
    claimUnifiedDailyMining(rollbackState, cfg, now, {
      persistFn() { throw new Error('KV write failed'); }
    });
  }, /KV write failed/);
  assert.equal(rollbackState.balance, 1.0);
  assert.equal(rollbackState.totalEarned, 0);
  assert.equal(rollbackState.miningEarnings, 0);
  assert.equal(rollbackState.lastFreeMiningClaimAt, now - MS_DAY);
  assert.equal(rollbackState.rewardHistory.length, 0);
  assert.equal(rollbackState.depositMining.pendingAccrued, 0);
});

test('9. Ledger entries (free_mining + deposit_mining with commissionTxId) equal balanceAfter - balanceBefore', async () => {
  const now = Date.now();
  const userId = '9001';
  const cfg = makePromoConfig();
  const initial = makeDepositorState(userId, 3, now, { balance: 4.25 });
  const kv = createMemoryKV({
    'zenivora:config:app': cfg,
    [`zenivora:user:${userId}`]: initial
  });
  const doNs = createDurableObjectNamespace(ReferralGiftCoordinator);
  const env = { ZENIVORA_KV: kv, REFERRAL_GIFT_DO: doNs };
  doNs.bindEnv(env);

  const stub = doNs.get(doNs.idFromName(`user:${userId}`));
  const res = await stub.fetch(new Request('https://internal/user/mining-claim', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId, now })
  }));
  const data = await res.json();
  assert.equal(res.status, 200);

  const saved = await kv.get(`zenivora:user:${userId}`, 'json');
  const freeEntry = saved.rewardHistory.find((e) => e.type === 'free_mining');
  const depEntry = saved.rewardHistory.find((e) => e.type === 'deposit_mining');
  assert.ok(freeEntry, 'free_mining ledger entry missing');
  assert.ok(depEntry, 'deposit_mining ledger entry missing');
  assert.equal(depEntry.id, data.commissionTxId);
  assert.equal(freeEntry.amount, data.freeClaimed);
  assert.equal(depEntry.amount, data.depositClaimed);

  const ledgerSum = addBalanceUsd(freeEntry.amount, depEntry.amount);
  const actualIncrease = roundBalanceUsd(data.balanceAfter - data.balanceBefore);
  assert.equal(ledgerSum, data.reward);
  assert.equal(actualIncrease, data.reward);
  assert.equal(roundBalanceUsd(saved.balance - 4.25), data.reward);
  assert.equal(roundBalanceUsd(saved.miningEarnings), data.reward);
  assert.equal(roundBalanceUsd(saved.totalEarned), data.reward);
});

test('10. Frontend index.html displays exact authoritative claimable reward and uses zero misleading fallback', async () => {
  const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const srcRound = extractFunctionSource(html, 'roundClientUsd');
  const srcFormat = extractFunctionSource(html, 'formatClientUsdValue');
  const srcRate = extractFunctionSource(html, 'formatMiningRateUsd');
  const srcRender = extractFunctionSource(html, 'renderDepositMiningSummaryUI');
  const srcClaim = extractAsyncFunctionSource(html, 'claimFreeMining');

  const elements = new Map();
  const makeEl = (id) => ({
    id,
    textContent: '',
    innerHTML: '',
    dataset: {},
    style: {},
    disabled: false
  });
  for (const id of [
    'hourlyProfit', 'dailyProfit', 'monthlyProfit',
    'freeMiningRewardDisplay', 'freeMiningCardDesc',
    'depositMiningRateBox', 'depositMiningRateTier', 'depositMiningRateVal',
    'depositMiningSub', 'freeClaimBtn', 'freeClaimBtnLabel', 'profileTotalEarned'
  ]) {
    elements.set(id, makeEl(id));
  }

  const messages = [];
  let updatedBalance = null;
  let fetchResponse = null;

  const sandbox = {
    Math,
    Number,
    String,
    Boolean,
    Array,
    JSON,
    Object,
    AbortController,
    setTimeout,
    clearTimeout,
    API_BASE: 'https://test.example',
    isClaimingFreeMining: false,
    freeMiningStatusLoaded: true,
    activeMiningSummaryState: {
      miningEnabled: true,
      freeDailyReward: 0.01,
      depositDailyReward: 0.9999,
      combinedDailyReward: 1.0099,
      combinedHourlyReward: 0.042079,
      combinedMonthlyReward: 30.297,
      freeClaimableReward: 0.01,
      depositClaimableReward: 0.559,
      totalClaimableReward: 0.569,
      depositIsPartialCycle: true,
      canClaim: true
    },
    activeDepositMiningState: {
      active: true,
      paused: false,
      tierName: 'Starter',
      dailyRate: 33.33,
      activePrincipal: 3,
      dailyReward: 0.9999,
      claimableReward: 0.559
    },
    liveAppConfig: { freeMiningReward: 0.01 },
    localStorage: { getItem: () => '', setItem: () => {} },
    document: { getElementById: (id) => elements.get(id) || null },
    window: { zvT: (s) => s },
    escapeHtml: (s) => String(s),
    updateTimer: () => {},
    getActiveTelegramUserId: () => '10001',
    getTelegramInitData: () => 'mock',
    _miningStateEpoch: 0,
    _lastCommittedClaimAt: 0,
    getOrCreatePendingClaimIdempotencyKey: (uid) => `mc_${uid}_testkey123`,
    clearPendingClaimIdempotencyKey: () => {},
    isStaleMiningResponse: () => false,
    applyFreeMiningState: () => true,
    applyDepositMiningUI: () => {},
    updateDisplayedBalance: (b) => { updatedBalance = b; },
    showFreeMiningMessage: (type, text) => messages.push({ type, text }),
    fetch: async () => fetchResponse
  };

  vm.createContext(sandbox);
  vm.runInContext(`${srcRound}\n${srcFormat}\n${srcRate}\n${srcRender}\n${srcClaim}`, sandbox);

  // Partial cycle displays exact $0.569 claimable (not misleading $1.01 / day)
  sandbox.renderDepositMiningSummaryUI();
  assert.match(elements.get('freeMiningRewardDisplay').innerHTML, /\$0\.569/);
  assert.match(elements.get('freeMiningRewardDisplay').innerHTML, /claimable/);
  assert.equal(
    elements.get('freeMiningCardDesc').textContent,
    'Ready: $0.01 Free + $0.559 accrued · Rate $1.01/day'
  );

  // Exact $1.00 claimable shows $1.00 claimable
  sandbox.activeMiningSummaryState.depositClaimableReward = 0.99;
  sandbox.activeMiningSummaryState.totalClaimableReward = 1.0;
  sandbox.activeMiningSummaryState.depositIsPartialCycle = false;
  sandbox.activeDepositMiningState.claimableReward = 0.99;
  sandbox.renderDepositMiningSummaryUI();
  assert.match(elements.get('freeMiningRewardDisplay').innerHTML, /\$1\.00/);
  assert.match(elements.get('freeMiningRewardDisplay').innerHTML, /claimable/);

  // claimFreeMining displays authoritative reward & partial note
  fetchResponse = {
    ok: true,
    status: 200,
    async json() {
      return {
        ok: true,
        claimed: true,
        reward: 0.569,
        freeClaimed: 0.01,
        depositClaimed: 0.559,
        newBalance: 1.569,
        totalBalance: 4.569,
        rewardBreakdown: { isPartialCycle: true }
      };
    }
  };
  await sandbox.claimFreeMining();
  assert.equal(updatedBalance, 1.569);
  assert.equal(messages.length, 1);
  assert.match(messages[0].text, /\+\$0\.569 USDT/);
  assert.match(messages[0].text, /accrued so far/);

  // No misleading fallback to liveAppConfig.freeMiningReward when backend returns 0
  messages.length = 0;
  fetchResponse = {
    ok: true,
    status: 200,
    async json() {
      return { ok: true, claimed: true, reward: 0, freeClaimed: 0, depositClaimed: 0, newBalance: 1.569 };
    }
  };
  await sandbox.claimFreeMining();
  assert.equal(messages.length, 0);
});

test('11. Withdrawal validation and upline referral commission rules stay intact (zero deduction from claimer)', async () => {
  // Withdrawal check unchanged
  const state = { balance: 1.5, lockedBalance: 3.0 };
  const okWd = validateWithdrawalRequestAmount(state, 1.0, { minWithdrawal: 0.1, withdrawalFee: 0 });
  assert.equal(okWd.ok, true);
  assert.equal(okWd.netAmount, 1.0);
  const badWd = validateWithdrawalRequestAmount(state, 2.0, { minWithdrawal: 0.1, withdrawalFee: 0 });
  assert.equal(badWd.ok, false);
  assert.equal(badWd.error, 'INSUFFICIENT_BALANCE');

  // Referral commission paid to upline without reducing claimer's credited reward
  const now = Date.now();
  const cfg = makePromoConfig();
  const sponsorId = '8801';
  const claimerId = '8802';
  const sponsor = makeDepositorState(sponsorId, 3, now, { balance: 0 });
  const claimer = makeDepositorState(claimerId, 3, now, { balance: 0 });
  claimer.referralData.referredBy = sponsorId;
  sponsor.referralData.referrals = [claimerId];

  const kv = createMemoryKV({
    'zenivora:config:app': cfg,
    [`zenivora:user:${sponsorId}`]: sponsor,
    [`zenivora:user:${claimerId}`]: claimer
  });
  const doNs = createDurableObjectNamespace(ReferralGiftCoordinator);
  const env = { ZENIVORA_KV: kv, REFERRAL_GIFT_DO: doNs };
  doNs.bindEnv(env);

  const claimerStub = doNs.get(doNs.idFromName(`user:${claimerId}`));
  const claimRes = await claimerStub.fetch(new Request('https://internal/user/mining-claim', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId: claimerId, now })
  }));
  const claimData = await claimRes.json();
  assert.equal(claimRes.status, 200);
  assert.equal(claimData.commissionEligible, true);
  assert.equal(claimData.reward, 1.009);
  assert.equal(claimData.balanceAfter, 1.009);

  // Confirm worker.js still exports default fetch handler cleanly alongside ReferralGiftCoordinator
  assert.equal(typeof worker.fetch, 'function');
  assert.equal(typeof ReferralGiftCoordinator, 'function');
});
