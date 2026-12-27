import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import vm from 'node:vm';
import { addBalanceUsd, roundBalanceUsd, toMicroUsd, validateWithdrawalRequestAmount } from './balances.js';
import {
  FREE_MINING_COOLDOWN_MS,
  calculateDepositMiningSnapshot,
  syncDepositMiningState,
  reconcileMiningCommitIntoState,
  claimUnifiedDailyMining
} from './mining.js';
import worker, { ReferralGiftCoordinator } from '../worker.js';
import { createDurableObjectNamespace } from './test-do-helper.js';

const MS_DAY = FREE_MINING_COOLDOWN_MS;
const TEST_BOT_TOKEN = '123456:TEST_IDEMP_BOT_TOKEN';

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

function buildSignedInitData(userObj, botToken = TEST_BOT_TOKEN) {
  const params = new URLSearchParams();
  params.set('auth_date', String(Math.floor(Date.now() / 1000)));
  params.set('query_id', `AA${Math.floor(Math.random() * 1e9)}`);
  params.set('user', JSON.stringify(userObj));
  const sorted = [...params.entries()].sort(([a], [b]) => a.localeCompare(b));
  const dataCheckString = sorted.map(([k, v]) => `${k}=${v}`).join('\n');
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const hash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
  params.set('hash', hash);
  return params.toString();
}

function makePromoConfig() {
  return {
    maintenanceMode: false,
    miningEnabled: true,
    freeMiningReward: 0.01,
    miningTiers: [
      { id: 'starter', name: 'Starter', minAmount: 3, maxAmount: 14.99, dailyRate: 33.33, enabled: true },
      { id: 'bronze', name: 'Bronze', minAmount: 15, maxAmount: 24.99, dailyRate: 33.33, enabled: true }
    ],
    referralCommissionLevels: { 1: 5, 2: 3, 3: 2, 4: 1, 5: 1 }
  };
}

function makeUser(userId, amount, now, overrides = {}) {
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
    deposits: amount > 0
      ? [{
          id: `DEP-${userId}-1`,
          txid: `0xdep${userId}`,
          amount,
          verifiedAmount: amount,
          status: 'Locked (120h)',
          credited: true,
          unlocked: false,
          approvedAt: lastClaim,
          unlockAt: lastClaim + 120 * 3600 * 1000
        }]
      : [],
    depositMining: amount > 0
      ? {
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
        }
      : null,
    withdrawals: [],
    rewardHistory: [],
    miningPackageMigrationV1: { migratedAt: lastClaim, activePrincipal: amount },
    referralData: {
      referredBy: null,
      referrals: [],
      verified: true,
      status: 'verified',
      mandatoryTasks: { channel: { joined: true }, group: { joined: true } }
    },
    welcomePackGranted: true,
    giftPacksAvailable: 0,
    giftPackStats: { welcomePackGranted: true },
    ...overrides
  };
}

function extractFn(html, name, isAsync = false) {
  const marker = `${isAsync ? 'async ' : ''}function ${name}(`;
  const start = html.indexOf(marker);
  assert.notEqual(start, -1, `Missing ${marker} in index.html`);
  const parenStart = html.indexOf('(', start);
  let pd = 0;
  let paramsEnd = -1;
  for (let i = parenStart; i < html.length; i++) {
    if (html[i] === '(') pd++;
    else if (html[i] === ')') {
      pd--;
      if (pd === 0) {
        paramsEnd = i;
        break;
      }
    }
  }
  const braceStart = html.indexOf('{', paramsEnd);
  let d = 0;
  for (let i = braceStart; i < html.length; i++) {
    if (html[i] === '{') d++;
    else if (html[i] === '}') {
      d--;
      if (d === 0) return html.slice(start, i + 1);
    }
  }
  throw new Error(`Unclosed ${marker}`);
}

test('Lifecycle 1-12: Claim -> Commit -> Stale KV Refresh -> Hydrate -> Retry (same key & no key) -> Stale Patch -> Refresh Again', async () => {
  const now = Date.now();
  const userId = '55001';
  const cfg = makePromoConfig();
  const preClaimUser = makeUser(userId, 3, now, { balance: 1.5 });
  // Simulate partial-cycle remainder so pendingAccruedRem preservation is explicitly tested.
  preClaimUser.depositMining.lastAccruedAt = now - Math.round(13.44 * 3600 * 1000) - 7321;
  preClaimUser.depositMining.pendingAccruedRem = 4123456;

  const kv = createMemoryKV({
    'zenivora:config:app': cfg,
    [`zenivora:user:${userId}`]: preClaimUser
  });
  const doNs = createDurableObjectNamespace(ReferralGiftCoordinator);
  const env = { ZENIVORA_KV: kv, REFERRAL_GIFT_DO: doNs, TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN };
  doNs.bindEnv(env);
  const stub = doNs.get(doNs.idFromName(`user:${userId}`));
  const idempKey = `mc_${userId}_lifecycle_key_001`;

  // 1. First successful claim credits exact micro-USD reward and commits DO record.
  const claim1Res = await stub.fetch(new Request('https://internal/user/mining-claim', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId, now, idempotencyKey: idempKey })
  }));
  const claim1 = await claim1Res.json();
  assert.equal(claim1Res.status, 200);
  assert.equal(claim1.claimed, true);
  assert.equal(claim1.authoritativeDO, true);
  assert.ok(claim1.claimTxId);
  assert.equal(claim1.idempotencyKey, idempKey);
  assert.equal(claim1.balanceBefore, 1.5);
  const expectedBalAfter = roundBalanceUsd(1.5 + claim1.reward);
  assert.equal(claim1.balanceAfter, expectedBalAfter);
  assert.equal(claim1.nextFreeMiningClaimAt, now + MS_DAY);
  assert.ok(claim1.lastMiningClaim && claim1.lastMiningClaim.claimTxId === claim1.claimTxId);

  const savedAfterClaim1 = await kv.get(`zenivora:user:${userId}`, 'json');
  const expectedRem = savedAfterClaim1.depositMining.pendingAccruedRem;
  const expectedPending = savedAfterClaim1.depositMining.pendingAccrued;
  assert.ok(expectedRem >= 0 && expectedRem < MS_DAY);

  // Verify ledger amount strictly matches actual balance mutation
  const freeEntry = savedAfterClaim1.rewardHistory.find((e) => e.type === 'free_mining');
  const depEntry = savedAfterClaim1.rewardHistory.find((e) => e.type === 'deposit_mining');
  assert.equal(addBalanceUsd(freeEntry.amount, depEntry.amount), claim1.reward);
  assert.equal(roundBalanceUsd(savedAfterClaim1.balance - 1.5), claim1.reward);

  // SIMULATE CLOUDFLARE KV EVENTUAL CONSISTENCY LAG: roll KV back to PRE-CLAIM snapshot!
  await kv.put(`zenivora:user:${userId}`, JSON.stringify(preClaimUser));

  // 2 & 3. Immediate page refresh hits /api/mining/free/status & /api/tasks/status while KV is STALE!
  const authHeaders = {
    'X-Telegram-Init-Data': buildSignedInitData({ id: Number(userId), username: `user_${userId}` })
  };
  const statusRes = await worker.fetch(new Request(`https://zenivora.example/api/mining/free/status?userId=${userId}`, {
    method: 'GET',
    headers: authHeaders
  }), env);
  const statusData = await statusRes.json();
  assert.equal(statusRes.status, 200);
  assert.equal(statusData.authoritativeDO, true);
  assert.equal(statusData.canClaim, false, 'Refresh MUST NOT re-enable Claim Now when DO has committed claim');
  assert.ok(statusData.remainingSeconds > 86000);
  assert.equal(statusData.nextFreeMiningClaimAt, now + MS_DAY);
  assert.equal(statusData.lastFreeMiningClaimAt, now);
  assert.equal(statusData.balance, expectedBalAfter, 'Refresh MUST NOT reverse committed balance');
  assert.equal(statusData.lastMiningClaim.claimTxId, claim1.claimTxId);

  // /api/tasks/status also reconciles from DO commit
  const tasksRes = await worker.fetch(new Request(`https://zenivora.example/api/tasks/status?userId=${userId}`, {
    method: 'GET',
    headers: authHeaders
  }), env);
  const tasksData = await tasksRes.json();
  assert.equal(tasksRes.status, 200);
  assert.equal(tasksData.authoritativeDO, true);
  assert.equal(tasksData.canClaim, false);
  assert.equal(tasksData.balance, expectedBalAfter);
  assert.equal(tasksData.nextFreeMiningClaimAt, now + MS_DAY);

  // 4 & 6. Interrupted response retry with SAME idempotencyKey while KV is still STALE returns ORIGINAL 200 payload and heals KV!
  const replayRes = await stub.fetch(new Request('https://internal/user/mining-claim', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId, now: now + 3000, idempotencyKey: idempKey })
  }));
  const replay = await replayRes.json();
  assert.equal(replayRes.status, 200);
  assert.equal(replay.idempotentReplay, true);
  assert.equal(replay.claimTxId, claim1.claimTxId);
  assert.equal(replay.reward, claim1.reward);
  assert.equal(replay.balanceAfter, expectedBalAfter);
  assert.equal(replay.balance, expectedBalAfter);
  assert.equal(replay.canClaim, false);

  const healedAfterReplay = await kv.get(`zenivora:user:${userId}`, 'json');
  assert.equal(healedAfterReplay.balance, expectedBalAfter);
  assert.equal(healedAfterReplay.lastFreeMiningClaimAt, now);
  assert.equal(healedAfterReplay.nextFreeMiningClaimAt, now + MS_DAY);
  assert.equal(healedAfterReplay.depositMining.pendingAccruedRem, expectedRem);
  assert.equal(healedAfterReplay.depositMining.pendingAccrued, expectedPending);
  assert.equal(healedAfterReplay.rewardHistory.length, 2, 'Replay must NOT duplicate ledger entries');

  // 7. Second claim with DIFFERENT/NO idempotencyKey returns 429 COOLDOWN_ACTIVE and NEVER reverses balance!
  await kv.put(`zenivora:user:${userId}`, JSON.stringify(preClaimUser)); // stale KV again!
  const secondRes = await stub.fetch(new Request('https://internal/user/mining-claim', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId, now: now + 5000 })
  }));
  const second = await secondRes.json();
  assert.equal(secondRes.status, 429);
  assert.equal(second.error, 'COOLDOWN_ACTIVE');
  assert.equal(second.authoritativeDO, true);
  assert.equal(second.balance, expectedBalAfter);
  assert.equal(second.totalEarned, claim1.reward);
  assert.equal(second.miningEarnings, claim1.reward);
  assert.equal(second.nextFreeMiningClaimAt, now + MS_DAY);

  // 8. Stale KV /user/patch write CANNOT overwrite committed claim or pendingAccruedRem!
  await kv.put(`zenivora:user:${userId}`, JSON.stringify(preClaimUser)); // stale KV again!
  const patchRes = await stub.fetch(new Request('https://internal/user/patch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId, op: 'profile_sync', overwrite: true, firstName: 'Updated Name' })
  }));
  const patchData = await patchRes.json();
  assert.equal(patchRes.status, 200);
  assert.equal(patchData.miningReconciled, true);

  const afterPatch = await kv.get(`zenivora:user:${userId}`, 'json');
  assert.equal(afterPatch.firstName, 'Updated Name');
  assert.equal(afterPatch.balance, expectedBalAfter);
  assert.equal(afterPatch.lastFreeMiningClaimAt, now);
  assert.equal(afterPatch.nextFreeMiningClaimAt, now + MS_DAY);
  assert.equal(afterPatch.depositMining.pendingAccruedRem, expectedRem);
  assert.equal(afterPatch.depositMining.pendingAccrued, expectedPending);
  assert.equal(afterPatch.rewardHistory.length, 2);

  // 9 & 10. Refresh again confirms permanent committed claim & intact pendingAccruedRem
  const finalStatusRes = await worker.fetch(new Request(`https://zenivora.example/api/mining/free/status?userId=${userId}`, {
    method: 'GET',
    headers: authHeaders
  }), env);
  const finalStatus = await finalStatusRes.json();
  assert.equal(finalStatus.canClaim, false);
  assert.equal(finalStatus.balance, expectedBalAfter);
  assert.equal(finalStatus.lastFreeMiningClaimAt, now);
  assert.equal(finalStatus.nextFreeMiningClaimAt, now + MS_DAY);
});

test('5. Two simultaneous identical claims create exactly one credit and return identical transaction identity', async () => {
  const now = Date.now();
  const userId = '55002';
  const cfg = makePromoConfig();
  const initial = makeUser(userId, 3, now, { balance: 0 });
  const kv = createMemoryKV({
    'zenivora:config:app': cfg,
    [`zenivora:user:${userId}`]: initial
  });
  const doNs = createDurableObjectNamespace(ReferralGiftCoordinator);
  const env = { ZENIVORA_KV: kv, REFERRAL_GIFT_DO: doNs };
  doNs.bindEnv(env);
  const stub = doNs.get(doNs.idFromName(`user:${userId}`));
  const sameKey = `mc_${userId}_concurrent_same`;

  const [r1, r2] = await Promise.all([
    stub.fetch(new Request('https://internal/user/mining-claim', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId, now, idempotencyKey: sameKey })
    })).then(async (r) => ({ status: r.status, data: await r.json() })),
    stub.fetch(new Request('https://internal/user/mining-claim', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId, now, idempotencyKey: sameKey })
    })).then(async (r) => ({ status: r.status, data: await r.json() }))
  ]);

  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(r1.data.claimTxId, r2.data.claimTxId);
  assert.equal(r1.data.reward, 1.009);
  assert.equal(r2.data.reward, 1.009);
  const replays = [r1, r2].filter((r) => r.data.idempotentReplay === true);
  assert.equal(replays.length, 1);

  const saved = await kv.get(`zenivora:user:${userId}`, 'json');
  assert.equal(saved.balance, 1.009);
  assert.equal(saved.rewardHistory.length, 2);
});

test('Legitimate post-claim withdrawal is NEVER overwritten by reconcileMiningCommitIntoState', () => {
  const now = 1_750_000_000_000;
  const stateAfterWithdrawal = makeUser('55003', 0, now + MS_DAY, {
    balance: 0.509,
    lastFreeMiningClaimAt: now,
    nextFreeMiningClaimAt: now + MS_DAY,
    totalEarned: 1.009,
    miningEarnings: 1.009,
    lastMiningClaim: {
      claimTxId: 'MINING-CLAIM-55003-initial',
      claimedAt: now,
      balanceBefore: 0,
      balanceAfter: 1.009,
      reward: 1.009
    }
  });
  const commit = {
    claimTxId: 'MINING-CLAIM-55003-initial',
    claimedAt: now,
    nextFreeMiningClaimAt: now + MS_DAY,
    reward: 1.009,
    balanceBefore: 0,
    balanceAfter: 1.009
  };
  const res = reconcileMiningCommitIntoState(stateAfterWithdrawal, commit);
  assert.equal(res.reconciled, false);
  assert.equal(stateAfterWithdrawal.balance, 0.509);
});

test('Pure claimUnifiedDailyMining idempotencyKey replay & rollback & BigInt pendingAccruedRem preservation', () => {
  const now = 1_750_000_000_000;
  const cfg = makePromoConfig();
  const state = makeUser('55004', 3, now, { balance: 0 });
  state.depositMining.lastAccruedAt = now - 3600 * 1000 * 12 - 12345;
  state.depositMining.pendingAccruedRem = 99999;

  // Failed persistFn rolls back completely including lastMiningClaim & miningClaimHistory
  assert.throws(() => {
    claimUnifiedDailyMining(state, cfg, now, {
      idempotencyKey: 'mc_fail_once',
      persistFn() { throw new Error('disk full'); }
    });
  }, /disk full/);
  assert.equal(state.balance, 0);
  assert.equal(state.lastMiningClaim, null);
  assert.equal(state.miningClaimHistory, undefined);
  assert.equal(state.depositMining.pendingAccruedRem, 99999);

  // Valid claim succeeds and records stable claimTxId + idempotencyKey
  const ok1 = claimUnifiedDailyMining(state, cfg, now, { idempotencyKey: 'mc_ok_once' });
  assert.equal(ok1.ok, true);
  const remAfter = state.depositMining.pendingAccruedRem;
  const pendingAfter = state.depositMining.pendingAccrued;

  // Replay with same idempotencyKey returns original result with zero mutation
  const replay = claimUnifiedDailyMining(state, cfg, now + 1000, { idempotencyKey: 'mc_ok_once' });
  assert.equal(replay.ok, true);
  assert.equal(replay.idempotentReplay, true);
  assert.equal(replay.claimTxId, ok1.claimTxId);
  assert.equal(replay.reward, ok1.reward);
  assert.equal(state.depositMining.pendingAccruedRem, remAfter);
  assert.equal(state.depositMining.pendingAccrued, pendingAfter);

  // Subsequent 15s accrueOnly polls continue cleanly from saved pendingAccruedRem
  syncDepositMiningState(state, cfg, now + 15000, { accrueOnly: true });
  assert.ok(toMicroUsd(state.depositMining.pendingAccrued) >= toMicroUsd(pendingAfter));

  // Existing withdrawal validation unchanged
  const wd = validateWithdrawalRequestAmount(state, 0.25, { minWithdrawal: 0.1, withdrawalFee: 0 });
  assert.equal(wd.ok, true);
});

test('Frontend index.html rejects stale/out-of-order status responses and preserves Claimed state across refresh', async () => {
  const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const srcEpochFn = extractFn(html, 'isStaleMiningResponse');
  const srcApply = extractFn(html, 'applyFreeMiningState');
  const srcTimer = extractFn(html, 'updateTimer');
  const srcRem = extractFn(html, 'getFreeMiningRemainingSeconds');
  const srcFetch = extractFn(html, 'fetchFreeMiningStatus', true);
  const srcGetKey = extractFn(html, 'getFreeMiningCacheKey');
  const srcGetLastKey = extractFn(html, 'getFreeMiningLastCacheKey');

  const store = new Map();
  const els = {
    freeTimer: { textContent: '' },
    nextTimer: { textContent: '' },
    freeClaimBtn: { disabled: false, style: { opacity: '1', cursor: 'pointer' } },
    freeClaimBtnLabel: { textContent: 'Claim Now', dataset: { i18nKey: 'Claim Now' } },
    profileTotalEarned: { textContent: '$0.00' }
  };

  let displayedBalance = 0;
  let resolveSlowStatus = null;
  const now = Date.now();
  const claimedAt = now;
  const nextAt = now + MS_DAY;

  const sandbox = {
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    JSON,
    Promise,
    AbortController,
    setTimeout,
    clearTimeout,
    API_BASE: 'https://test.example',
    nextFreeMiningClaimAt: null,
    freeMiningServerOffsetMs: 0,
    freeMiningStatusLoaded: false,
    isClaimingFreeMining: false,
    _miningStateEpoch: 0,
    _lastCommittedClaimAt: 0,
    _freeMiningStatusInFlight: null,
    _lastFreeMiningStatusAt: 0,
    activeMiningSummaryState: { canClaim: true },
    activeDepositMiningState: { paused: false },
    liveAppConfig: { miningEnabled: true },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k)
    },
    document: { getElementById: (id) => els[id] || null },
    window: { zvT: (s) => s },
    getActiveTelegramUserId: () => '99001',
    formatClientUsdValue: (v) => Number(v).toFixed(3),
    updateDisplayedBalance: (b) => { displayedBalance = b; },
    applyDepositMiningUI: () => {},
    fetch: () => new Promise((resolve) => { resolveSlowStatus = resolve; })
  };

  vm.createContext(sandbox);
  vm.runInContext(
    `${srcGetKey}\n${srcGetLastKey}\n${srcEpochFn}\n${srcRem}\n${srcTimer}\n${srcApply}\n${srcFetch}`,
    sandbox
  );

  // Start an in-flight status fetch BEFORE the claim finishes
  const slowFetchPromise = sandbox.fetchFreeMiningStatus({ force: true });

  // Claim succeeds while status fetch is still in flight
  sandbox._miningStateEpoch = 1;
  sandbox.applyFreeMiningState({
    ok: true,
    claimed: true,
    authoritativeDO: true,
    serverTime: now,
    lastFreeMiningClaimAt: claimedAt,
    nextFreeMiningClaimAt: nextAt
  }, '99001');
  displayedBalance = 1.009;
  assert.equal(els.freeClaimBtn.disabled, true);
  assert.equal(els.freeClaimBtnLabel.textContent, 'Claimed');
  assert.equal(store.get('zenivora_free_mining_next_99001'), String(nextAt));
  assert.equal(store.get('zenivora_free_mining_last_99001'), String(claimedAt));

  // Slow pre-claim status fetch finally resolves with STALE pre-claim data (canClaim: true, balance: 0)!
  resolveSlowStatus({
    ok: true,
    async json() {
      return {
        ok: true,
        authoritativeDO: true,
        serverTime: now - 500,
        lastFreeMiningClaimAt: now - MS_DAY,
        nextFreeMiningClaimAt: now - 500,
        canClaim: true,
        balance: 0
      };
    }
  });
  await slowFetchPromise;

  // Stale response MUST be ignored: Claim button stays Claimed and balance stays 1.009!
  assert.equal(displayedBalance, 1.009);
  assert.equal(els.freeClaimBtn.disabled, true);
  assert.equal(els.freeClaimBtnLabel.textContent, 'Claimed');
  assert.equal(sandbox.nextFreeMiningClaimAt, nextAt);

  // Simulate non-authoritative stale response on refresh with nextFreeMiningClaimAt: null
  const acceptedNull = sandbox.applyFreeMiningState({
    ok: true,
    authoritativeDO: false,
    serverTime: now + 1000,
    lastFreeMiningClaimAt: null,
    nextFreeMiningClaimAt: null
  }, '99001');
  assert.equal(acceptedNull, false);
  assert.equal(els.freeClaimBtn.disabled, true);
  assert.equal(els.freeClaimBtnLabel.textContent, 'Claimed');
});

test('Referral/auth helper sanity check stays valid', () => {
  const initData = buildSignedInitData({ id: 99999, username: 'check' });
  assert.ok(initData.includes('hash='));
});
