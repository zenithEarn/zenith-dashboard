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
  REFERRAL_GIFT_LEASE_MS,
  buildReferralGiftIdempKey,
  createReferralGiftReservationRecord,
  hasReferrerRecordedGiftAward
} from './referrals.js';
import { DAILY_GIFT_PACK_LIMIT } from './gifts.js';

const TEST_BOT_TOKEN = '123456789:TEST_BOT_TOKEN_CONCURRENCY_ONLY';
const TEST_ADMIN_SECRET = 'test_admin_secret_concurrency_only';
const ADMIN_ID = '9990001';

const DEFAULT_TASKS = [
  { id: 'task_channel', title: 'Channel', url: 'https://t.me/ZenivoraUpdate', chatTarget: '@ZenivoraUpdate', verificationType: 'telegram_channel', reward: 0.01, enabled: true },
  { id: 'task_group', title: 'Group', url: 'https://t.me/ZenivoraCommunity', chatTarget: '@ZenivoraCommunity', verificationType: 'telegram_group', reward: 0.01, enabled: true }
];

function createSharedKV(seed = {}, { putHook = null } = {}) {
  const store = new Map(Object.entries(seed).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
  return {
    store,
    async get(key) {
      return store.has(key) ? store.get(key) : null;
    },
    async put(key, val) {
      if (typeof putHook === 'function') {
        await putHook(key, val, store);
      }
      store.set(key, typeof val === 'string' ? val : JSON.stringify(val));
    },
    async delete(key) {
      store.delete(key);
    },
    async list({ prefix = '' } = {}) {
      const keys = [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name }));
      return { keys, list_complete: true };
    }
  };
}

function signInitData(user, botToken = TEST_BOT_TOKEN, authDateSec = Math.floor(Date.now() / 1000)) {
  const params = new URLSearchParams();
  params.set('auth_date', String(authDateSec));
  params.set('user', JSON.stringify(user));
  const checkStr = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const hash = crypto.createHmac('sha256', secretKey).update(checkStr).digest('hex');
  params.set('hash', hash);
  return params.toString();
}

function makeUser(id, overrides = {}) {
  return {
    userId: String(id),
    username: `user_${id}`,
    firstName: `User ${id}`,
    status: 'active',
    balance: 0,
    lockedBalance: 0,
    totalEarned: 0,
    referralEarnings: 0,
    totalReferrals: 0,
    createdAt: Date.now() - 60000,
    welcomePackGranted: true,
    referralData: {
      referredBy: null,
      referrals: [],
      verified: false,
      status: 'none',
      mandatoryTasks: {}
    },
    tasks: {
      task_channel: { verified: false, claimed: false },
      task_group: { verified: false, claimed: false }
    },
    security: {},
    deposits: [],
    withdrawals: [],
    claimedTasks: [],
    rewardHistory: [],
    giftPacksAvailable: 0,
    giftPackStats: {
      welcomePackGranted: true,
      welcomePackGrantId: `WELCOME_${id}`,
      totalAwarded: 0,
      totalOpened: 0,
      totalRewards: 0,
      awardedReferralIds: []
    },
    ...overrides
  };
}

async function withMockTelegramFetch(fn, { delayMs = 0 } = {}) {
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const s = String(url);
    if (s.includes('getChatMember')) {
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      return new Response(JSON.stringify({ ok: true, result: { status: 'member', user: { is_bot: false } } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    return new Response(JSON.stringify({ ok: true, result: {} }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  };
  try {
    return await fn();
  } finally {
    globalThis.fetch = prevFetch;
  }
}

async function loadWorkerIsolate(tag) {
  const mod = await import(`../worker.js?isolate=${encodeURIComponent(tag)}_${Date.now()}`);
  return mod.default;
}

function seedReferralPair(referrerId, referredId, opts = {}) {
  const rId = String(referrerId);
  const uId = String(referredId);
  const existingPacks = Number(opts.existingReferrerPacks) || 0;
  const existingAwardedIds = Array.isArray(opts.existingAwardedIds) ? opts.existingAwardedIds : [];
  return {
    'zenivora:tasks:config': DEFAULT_TASKS,
    'zenivora:users:index': [rId, uId],
    [`zenivora:user:${rId}`]: makeUser(rId, {
      giftPacksAvailable: existingPacks,
      giftPackStats: {
        welcomePackGranted: true,
        welcomePackGrantId: `WELCOME_${rId}`,
        totalAwarded: existingPacks,
        totalOpened: 0,
        totalRewards: 0,
        awardedReferralIds: existingAwardedIds
      }
    }),
    [`zenivora:user:${uId}`]: makeUser(uId, {
      referralData: {
        referredBy: rId,
        referredAt: Date.now() - 10000,
        verified: false,
        status: opts.status || 'pending',
        mandatoryTasks: {},
        ...(opts.referredDataOverrides || {})
      }
    })
  };
}

function callVerifyMembership(wInstance, env, userId, reqNum = 0) {
  const initData = signInitData({ id: Number(userId), is_bot: false, first_name: `U${userId}` });
  const ipOctet = (reqNum % 250) + 1;
  return wInstance.fetch(new Request('https://zenivora.test/api/referrals/verify-membership', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Telegram-Init-Data': initData,
      'CF-Connecting-IP': `198.51.100.${ipOctet}`,
      'CF-Ray': `conc-verify-${userId}-${reqNum}`
    },
    body: JSON.stringify({ deviceId: `zd_conc_${userId}_${reqNum}` })
  }), env, { waitUntil() {} });
}

function callReconcile(wInstance, env, { dryRun = false } = {}) {
  return wInstance.fetch(new Request('https://zenivora.test/api/admin/referrals/reconcile', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Admin-Secret': TEST_ADMIN_SECRET
    },
    body: JSON.stringify({ dryRun, cursor: 0, batchSize: 50, includeFlagged: true })
  }), env, { waitUntil() {} });
}

function callAdminDecision(wInstance, env, userId, decision = 'approve') {
  return wInstance.fetch(new Request('https://zenivora.test/api/admin/anti-fraud/decision', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Admin-Secret': TEST_ADMIN_SECRET
    },
    body: JSON.stringify({ userId: String(userId), decision, reason: 'Concurrency test' })
  }), env, { waitUntil() {} });
}

test('Worker fails closed (503 ATOMIC_COORDINATOR_UNAVAILABLE) when REFERRAL_GIFT_DO is unbound', async () => {
  const kv = createSharedKV(seedReferralPair('1001', '1002'));
  const envNoDO = {
    ZENIVORA_KV: kv,
    TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN,
    ADMIN_SECRET: TEST_ADMIN_SECRET,
    ADMIN_TELEGRAM_IDS: ADMIN_ID
  };

  await withMockTelegramFetch(async () => {
    const verifyRes = await callVerifyMembership(worker, envNoDO, '1002', 1);
    const verifyJson = await verifyRes.json();
    assert.equal(verifyRes.status, 503);
    assert.equal(verifyJson.error, 'ATOMIC_COORDINATOR_UNAVAILABLE');

    const recDryRes = await callReconcile(worker, envNoDO, { dryRun: true });
    const recDryJson = await recDryRes.json();
    assert.equal(recDryRes.status, 200);
    assert.equal(recDryJson.dryRun, true);
    assert.equal(recDryJson.stats.wouldVerify, 1);
    assert.equal(recDryJson.stats.packsWouldAward, 1);

    const recLiveRes = await callReconcile(worker, envNoDO, { dryRun: false });
    const recLiveJson = await recLiveRes.json();
    assert.equal(recLiveRes.status, 503);
    assert.equal(recLiveJson.error, 'ATOMIC_COORDINATOR_UNAVAILABLE');

    const adminRes = await callAdminDecision(worker, envNoDO, '1002', 'approve');
    const adminJson = await adminRes.json();
    assert.equal(adminRes.status, 503);
    assert.equal(adminJson.error, 'ATOMIC_COORDINATOR_UNAVAILABLE');
  });

  const referrer = JSON.parse(kv.store.get('zenivora:user:1001'));
  const referred = JSON.parse(kv.store.get('zenivora:user:1002'));
  assert.equal(referrer.giftPacksAvailable, 0);
  assert.equal(referrer.giftPackStats.awardedReferralIds.length, 0);
  assert.equal(referred.referralData.verified, false);
});

test('Worker separate isolates: simultaneous user verify-membership + admin reconcile awards exact 1 Gift Pack', async () => {
  const kv = createSharedKV(seedReferralPair('2001', '2002'));
  const sharedDO = createDurableObjectNamespace(ReferralGiftCoordinator);
  const workerA = await loadWorkerIsolate('isoA');
  const workerB = await loadWorkerIsolate('isoB');
  const envA = { ZENIVORA_KV: kv, REFERRAL_GIFT_DO: sharedDO, TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN, ADMIN_SECRET: TEST_ADMIN_SECRET, ADMIN_TELEGRAM_IDS: ADMIN_ID };
  const envB = { ZENIVORA_KV: kv, REFERRAL_GIFT_DO: sharedDO, TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN, ADMIN_SECRET: TEST_ADMIN_SECRET, ADMIN_TELEGRAM_IDS: ADMIN_ID };
  sharedDO.bindEnv(envA);

  await withMockTelegramFetch(async () => {
    const [rUser, rAdmin] = await Promise.all([
      callVerifyMembership(workerA, envA, '2002', 1),
      callReconcile(workerB, envB, { dryRun: false })
    ]);
    assert.ok([200, 409].includes(rUser.status));
    assert.equal(rAdmin.status, 200);
  }, { delayMs: 5 });

  const referrer = JSON.parse(kv.store.get('zenivora:user:2001'));
  const referred = JSON.parse(kv.store.get('zenivora:user:2002'));
  assert.equal(referrer.giftPacksAvailable, 1);
  assert.equal(referrer.giftPackStats.totalAwarded, 1);
  assert.equal(referrer.giftPackStats.awardedReferralIds.filter((id) => String(id) === '2002').length, 1);
  assert.equal(referred.referralData.verified, true);
  assert.equal(sharedDO._inspect('ref_gift:2002').record.status, 'completed');
});

for (const count of [2, 10, 50, 100]) {
  test(`Worker ${count} simultaneous requests across separate isolates award exact 1 Gift Pack (plus duplicate retries)`, async () => {
    const rId = String(3000 + count * 10);
    const uId = String(3001 + count * 10);
    const kv = createSharedKV(seedReferralPair(rId, uId));
    const sharedDO = createDurableObjectNamespace(ReferralGiftCoordinator);
    // Load distinct Worker module isolates (independent isolate-local referralRegisterLocks!)
    const isolateCount = Math.min(count, 6);
    const isolates = [];
    for (let i = 0; i < isolateCount; i++) {
      isolates.push(await loadWorkerIsolate(`burst_${count}_${i}`));
    }
    const env = {
      ZENIVORA_KV: kv,
      REFERRAL_GIFT_DO: sharedDO,
      TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN,
      ADMIN_SECRET: TEST_ADMIN_SECRET,
      ADMIN_TELEGRAM_IDS: ADMIN_ID
    };
    sharedDO.bindEnv(env);

    await withMockTelegramFetch(async () => {
      const promises = [];
      for (let i = 0; i < count; i++) {
        const iso = isolates[i % isolates.length];
        if (i % 3 === 0) {
          promises.push(callVerifyMembership(iso, env, uId, i));
        } else if (i % 3 === 1) {
          promises.push(callReconcile(iso, env, { dryRun: false }));
        } else {
          promises.push(callAdminDecision(iso, env, uId, 'approve'));
        }
      }
      const responses = await Promise.all(promises);
      let okCount = 0;
      for (const res of responses) {
        if (res.status === 200) okCount += 1;
        assert.ok([200, 409, 429].includes(res.status), `Unexpected HTTP status ${res.status}`);
      }
      assert.ok(okCount >= 1, 'Expected at least one 200 response in burst');

      // Duplicate retries after completion must award 0 extra packs
      const retry1 = await callVerifyMembership(isolates[0], env, uId, 240);
      const retry2 = await callReconcile(isolates[1 % isolates.length], env, { dryRun: false });
      const retry3 = await callAdminDecision(isolates[0], env, uId, 'approve');
      assert.equal(retry1.status, 200);
      assert.equal(retry2.status, 200);
      assert.equal(retry3.status, 200);
      const retry1Json = await retry1.json();
      const retry2Json = await retry2.json();
      const retry3Json = await retry3.json();
      assert.equal(Number(retry1Json.packsAwarded || 0), 0);
      assert.equal(Number(retry2Json.stats?.packsAwarded || 0), 0);
      assert.equal(Number(retry3Json.packsAwarded || 0), 0);
    }, { delayMs: 2 });

    const referrer = JSON.parse(kv.store.get(`zenivora:user:${rId}`));
    const referred = JSON.parse(kv.store.get(`zenivora:user:${uId}`));
    assert.equal(referrer.giftPacksAvailable, 1);
    assert.equal(referrer.giftPackStats.totalAwarded, 1);
    assert.equal(referrer.giftPackStats.awardedReferralIds.filter((id) => String(id) === uId).length, 1);
    assert.equal(referred.referralData.verified, true);
    assert.equal(sharedDO._inspect(`ref_gift:${uId}`).record.status, 'completed');
    assert.equal(DAILY_GIFT_PACK_LIMIT, 5);
  });
}

test('Worker crash after DO marker creation (pre-reward): pre-write release and stale lease reclaim award exact 1 pack', async () => {
  // Case A: exception before referrer reward is persisted -> immediate release & retry succeeds
  let failReferrerPutOnce = true;
  const kvA = createSharedKV(seedReferralPair('4001', '4002'), {
    putHook: async (key) => {
      if (failReferrerPutOnce && key === 'zenivora:user:4001') {
        failReferrerPutOnce = false;
        throw new Error('SIMULATED_PRE_REWARD_KV_FAILURE');
      }
    }
  });
  const doA = createDurableObjectNamespace(ReferralGiftCoordinator);
  const envA = { ZENIVORA_KV: kvA, REFERRAL_GIFT_DO: doA, TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN, ADMIN_SECRET: TEST_ADMIN_SECRET, ADMIN_TELEGRAM_IDS: ADMIN_ID };
  doA.bindEnv(envA);

  await withMockTelegramFetch(async () => {
    const first = await callVerifyMembership(worker, envA, '4002', 1);
    assert.equal(first.status, 500);
    // Confirm the fault hook actually fired inside the DO lease before release
    assert.equal(failReferrerPutOnce, false, 'Expected simulated pre-reward KV failure to fire');
    // Marker was safely released because reward was NOT persisted
    const inspected = doA._inspect('ref_gift:4002');
    assert.equal(inspected?.record, undefined);
    const referrerAfterFail = JSON.parse(kvA.store.get('zenivora:user:4001'));
    assert.equal(referrerAfterFail.giftPacksAvailable, 0);

    // Retry succeeds cleanly and awards exact 1 pack
    const retry = await callVerifyMembership(worker, envA, '4002', 2);
    assert.equal(retry.status, 200);
    const referrerAfterRetry = JSON.parse(kvA.store.get('zenivora:user:4001'));
    assert.equal(referrerAfterRetry.giftPacksAvailable, 1);
    assert.equal(doA._inspect('ref_gift:4002').record.status, 'completed');
  });

  // Case B: hard process crash leaves stale `reserved` marker with no reward persisted
  const kvB = createSharedKV(seedReferralPair('4011', '4012'));
  const doB = createDurableObjectNamespace(ReferralGiftCoordinator);
  const staleRecord = createReferralGiftReservationRecord({
    referrerId: '4011',
    referredId: '4012',
    claimToken: 'crashed-token-pre-reward',
    now: Date.now() - (REFERRAL_GIFT_LEASE_MS + 10000),
    source: 'verify_membership'
  });
  doB._seedRaw('ref_gift:4012', 'record', staleRecord);
  const envB = { ZENIVORA_KV: kvB, REFERRAL_GIFT_DO: doB, TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN, ADMIN_SECRET: TEST_ADMIN_SECRET, ADMIN_TELEGRAM_IDS: ADMIN_ID };
  doB.bindEnv(envB);

  await withMockTelegramFetch(async () => {
    const res = await callReconcile(worker, envB, { dryRun: false });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.stats.packsAwarded, 1);
  });
  const referrerB = JSON.parse(kvB.store.get('zenivora:user:4011'));
  assert.equal(referrerB.giftPacksAvailable, 1);
  assert.equal(doB._inspect('ref_gift:4012').record.status, 'completed');
});

test('Worker crash after reward creation (post-reward, pre-DO-commit): recovery commits DO with 0 extra packs and preserves existing rewards', async () => {
  const kv = createSharedKV(seedReferralPair('4101', '4102', { existingReferrerPacks: 2, existingAwardedIds: ['9999'] }));
  const baseDO = createDurableObjectNamespace(ReferralGiftCoordinator);
  let failCommitOnce = true;
  const flakyCommitDO = {
    idFromName: (name) => baseDO.idFromName(name),
    get: (id) => {
      const stub = baseDO.get(id);
      return {
        fetch: async (request) => {
          const url = new URL(request.url);
          if (failCommitOnce && url.pathname === '/commit') {
            failCommitOnce = false;
            return new Response(JSON.stringify({ ok: false, error: 'SIMULATED_COMMIT_CRASH' }), {
              status: 500,
              headers: { 'Content-Type': 'application/json' }
            });
          }
          return stub.fetch(request);
        }
      };
    }
  };
  const env = { ZENIVORA_KV: kv, REFERRAL_GIFT_DO: flakyCommitDO, TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN, ADMIN_SECRET: TEST_ADMIN_SECRET, ADMIN_TELEGRAM_IDS: ADMIN_ID };
  baseDO.bindEnv(env);

  await withMockTelegramFetch(async () => {
    // First attempt persists reward on referrer, then crashes on DO /commit
    const first = await callVerifyMembership(worker, env, '4102', 1);
    assert.equal(first.status, 500);
    assert.equal(baseDO._inspect('ref_gift:4102').record.status, 'reserved');
    const midReferrer = JSON.parse(kv.store.get('zenivora:user:4101'));
    assert.equal(midReferrer.giftPacksAvailable, 3); // 2 existing + 1 new
    assert.equal(hasReferrerRecordedGiftAward(midReferrer, '4102'), true);

    // Retry via admin reconcile must NOT double-award, must recover DO to completed
    const rec = await callReconcile(worker, env, { dryRun: false });
    assert.equal(rec.status, 200);
    const recJson = await rec.json();
    assert.equal(recJson.stats.packsAwarded, 0);

    // Retry via verify-membership must also award 0 extra packs
    const retry = await callVerifyMembership(worker, env, '4102', 2);
    assert.equal(retry.status, 200);
    const retryJson = await retry.json();
    assert.equal(Number(retryJson.packsAwarded || 0), 0);
  });

  const finalReferrer = JSON.parse(kv.store.get('zenivora:user:4101'));
  assert.equal(finalReferrer.giftPacksAvailable, 3); // preserved 2 + exact 1 new
  assert.equal(finalReferrer.giftPackStats.awardedReferralIds.includes('9999'), true);
  assert.equal(finalReferrer.giftPackStats.awardedReferralIds.filter((id) => String(id) === '4102').length, 1);
  assert.equal(baseDO._inspect('ref_gift:4102').record.status, 'completed');
  assert.ok(kv.store.has(buildReferralGiftIdempKey('4102')));
});

test('Express server: O_CREAT|O_EXCL durable marker handles simultaneous requests (2/10/50/100), retries, and crash recovery', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zenivora-conc-exp-'));
  const dbFile = path.join(tmpDir, 'user_store_db.json');
  const markerDir = path.join(tmpDir, '.zenivora_ref_gift_idemp');
  const port = 34500 + Math.floor(Math.random() * 500);

  // Seed 4 referral pairs for bursts of 2, 10, 50, 100 + 2 pairs for pre/post crash recovery
  const seed = {
    'zenivora:tasks:config': DEFAULT_TASKS,
    'zenivora:users:index': []
  };
  const pairs = [
    ['5101', '5102', 2],
    ['5201', '5202', 10],
    ['5301', '5302', 50],
    ['5401', '5402', 100]
  ];
  for (const [rId, uId] of pairs) {
    seed['zenivora:users:index'].push(rId, uId);
    const r = makeUser(rId);
    const u = makeUser(uId, {
      referralData: { referredBy: rId, referredAt: Date.now() - 10000, verified: false, status: 'pending', mandatoryTasks: {} }
    });
    seed[`zenivora:user:${rId}`] = r;
    seed[rId] = r;
    seed[`zenivora:user:${uId}`] = u;
    seed[uId] = u;
  }

  // Pair 5501/5502: pre-reward stale reserved marker on disk
  seed['zenivora:users:index'].push('5501', '5502');
  const r5501 = makeUser('5501');
  const u5502 = makeUser('5502', {
    referralData: { referredBy: '5501', referredAt: Date.now() - 10000, verified: false, status: 'pending', mandatoryTasks: {} }
  });
  seed['zenivora:user:5501'] = r5501;
  seed['5501'] = r5501;
  seed['zenivora:user:5502'] = u5502;
  seed['5502'] = u5502;

  // Pair 5601/5602: post-reward crash (referrer already has award in awardedReferralIds, marker still reserved)
  seed['zenivora:users:index'].push('5601', '5602');
  const r5601 = makeUser('5601', {
    giftPacksAvailable: 1,
    giftPackStats: { welcomePackGranted: true, welcomePackGrantId: 'WELCOME_5601', totalAwarded: 1, totalOpened: 0, totalRewards: 0, awardedReferralIds: ['5602'] }
  });
  const u5602 = makeUser('5602', {
    referralData: { referredBy: '5601', referredAt: Date.now() - 10000, verified: false, status: 'pending', mandatoryTasks: {} }
  });
  seed['zenivora:user:5601'] = r5601;
  seed['5601'] = r5601;
  seed['zenivora:user:5602'] = u5602;
  seed['5602'] = u5602;

  fs.writeFileSync(dbFile, JSON.stringify(seed, null, 2));
  fs.mkdirSync(markerDir, { recursive: true });
  fs.writeFileSync(
    path.join(markerDir, 'ref_gift_5502.json'),
    JSON.stringify(createReferralGiftReservationRecord({
      referrerId: '5501',
      referredId: '5502',
      claimToken: 'stale-pre-reward-disk',
      now: Date.now() - (REFERRAL_GIFT_LEASE_MS + 10000),
      source: 'verify_membership'
    }), null, 2)
  );
  fs.writeFileSync(
    path.join(markerDir, 'ref_gift_5602.json'),
    JSON.stringify(createReferralGiftReservationRecord({
      referrerId: '5601',
      referredId: '5602',
      claimToken: 'post-reward-crash-disk',
      now: Date.now(),
      source: 'verify_membership'
    }), null, 2)
  );

  // Preload fetch mock inside Express child process via --import data URL
  const mockFetchCode = `
    globalThis.fetch = async (url) => {
      if (String(url).includes('getChatMember')) {
        return new Response(JSON.stringify({ ok: true, result: { status: 'member', user: { is_bot: false } } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return new Response(JSON.stringify({ ok: true, result: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    };
  `;
  const mockLoaderPath = path.join(tmpDir, 'mock-fetch.mjs');
  fs.writeFileSync(mockLoaderPath, mockFetchCode);

  const child = spawn(process.execPath, ['--import', mockLoaderPath, 'server.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      ZENIVORA_DB_FILE: dbFile,
      TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN,
      ADMIN_SECRET: TEST_ADMIN_SECRET,
      ADMIN_TELEGRAM_IDS: ADMIN_ID
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  try {
    const baseUrl = `http://127.0.0.1:${port}`;
    // Wait for server startup
    let ready = false;
    for (let i = 0; i < 60; i++) {
      try {
        const res = await fetch(`${baseUrl}/api/app/config`);
        if (res.ok) { ready = true; break; }
      } catch (_) {}
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(ready, true, 'Express server did not start in time');

    const expVerify = (uId, n) => fetch(`${baseUrl}/api/referrals/verify-membership`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Telegram-Init-Data': signInitData({ id: Number(uId), is_bot: false })
      },
      body: JSON.stringify({ deviceId: `zd_exp_${uId}_${n}` })
    });
    const expReconcile = () => fetch(`${baseUrl}/api/admin/referrals/reconcile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Admin-Secret': TEST_ADMIN_SECRET },
      body: JSON.stringify({ dryRun: false, cursor: 0, batchSize: 50, includeFlagged: true })
    });
    const expApprove = (uId) => fetch(`${baseUrl}/api/admin/anti-fraud/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Admin-Secret': TEST_ADMIN_SECRET },
      body: JSON.stringify({ userId: String(uId), decision: 'approve', reason: 'Express concurrency test' })
    });

    for (const [rId, uId, count] of pairs) {
      const reqs = [];
      for (let i = 0; i < count; i++) {
        if (i % 3 === 0) reqs.push(expVerify(uId, i));
        else if (i % 3 === 1) reqs.push(expApprove(uId));
        else reqs.push(expReconcile());
      }
      const resps = await Promise.all(reqs);
      for (const r of resps) {
        assert.ok([200, 409, 429].includes(r.status), `Express burst(${count}) unexpected status ${r.status}`);
      }
      const retry = await expApprove(uId);
      assert.equal(retry.status, 200);
      const retryJson = await retry.json();
      assert.equal(Number(retryJson.packsAwarded || 0), 0);

      const disk = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
      const referrer = disk[`zenivora:user:${rId}`];
      assert.equal(referrer.giftPacksAvailable, 1, `Express burst(${count}) expected exact 1 pack for ${rId}`);
      assert.equal(referrer.giftPackStats.awardedReferralIds.filter((id) => String(id) === uId).length, 1);
      const marker = JSON.parse(fs.readFileSync(path.join(markerDir, `ref_gift_${uId}.json`), 'utf8'));
      assert.equal(marker.status, 'completed');
    }

    // Stale pre-reward recovery (5502) and post-reward crash recovery (5602)
    const recPre = await expApprove('5502');
    assert.equal(recPre.status, 200);
    const recPost = await expApprove('5602');
    assert.equal(recPost.status, 200);
    const recPostJson = await recPost.json();
    assert.equal(Number(recPostJson.packsAwarded || 0), 0);

    const finalDisk = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
    assert.equal(finalDisk['zenivora:user:5501'].giftPacksAvailable, 1);
    assert.equal(finalDisk['zenivora:user:5601'].giftPacksAvailable, 1);
    assert.equal(JSON.parse(fs.readFileSync(path.join(markerDir, 'ref_gift_5502.json'), 'utf8')).status, 'completed');
    assert.equal(JSON.parse(fs.readFileSync(path.join(markerDir, 'ref_gift_5602.json'), 'utf8')).status, 'completed');
    assert.equal(JSON.parse(fs.readFileSync(path.join(markerDir, 'ref_gift_5602.json'), 'utf8')).recovered, true);
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 150));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ReferralGiftCoordinator DO: 100 simultaneous unthrottled /claim requests yield exact 1 winner and 99 rejections', async () => {
  const ns = createDurableObjectNamespace(ReferralGiftCoordinator);
  const stub = ns.get(ns.idFromName('ref_gift:777777'));
  const now = Date.now();

  const claims = await Promise.all(
    Array.from({ length: 100 }, (_, i) => stub.fetch(new Request('https://referral-gift-coordinator.internal/claim', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        referrerId: '777776',
        referredId: '777777',
        claimToken: `tok_${i}`,
        source: i % 2 === 0 ? 'verify_membership' : 'reconcile_backfill',
        now,
        staleMs: REFERRAL_GIFT_LEASE_MS
      })
    })).then((r) => r.json()))
  );

  const winners = claims.filter((c) => c.allowed === true);
  const blocked = claims.filter((c) => c.allowed === false && c.inProgress === true);
  assert.equal(winners.length, 1, 'Exact 1 caller must win the DO lease');
  assert.equal(blocked.length, 99, 'All other 99 simultaneous callers must see inProgress');

  // Commit with winning token succeeds; committing with losing token is rejected 409
  const badCommit = await stub.fetch(new Request('https://referral-gift-coordinator.internal/commit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ claimToken: 'wrong-token', packsAwarded: 1, now, allowRecovery: false })
  }));
  assert.equal(badCommit.status, 409);

  const goodCommit = await stub.fetch(new Request('https://referral-gift-coordinator.internal/commit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ claimToken: winners[0].claimToken, packsAwarded: 1, now, allowRecovery: false })
  }));
  assert.equal(goodCommit.status, 200);

  // Release after completed NEVER deletes completed record
  await stub.fetch(new Request('https://referral-gift-coordinator.internal/release', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ claimToken: winners[0].claimToken })
  }));
  assert.equal(ns._inspect('ref_gift:777777').record.status, 'completed');

  // Subsequent 50 concurrent claims all return alreadyAwarded: true
  const retries = await Promise.all(
    Array.from({ length: 50 }, (_, i) => stub.fetch(new Request('https://referral-gift-coordinator.internal/claim', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ referrerId: '777776', referredId: '777777', claimToken: `retry_${i}`, source: 'retry', now, staleMs: REFERRAL_GIFT_LEASE_MS })
    })).then((r) => r.json()))
  );
  assert.equal(retries.filter((r) => r.allowed === true).length, 0);
  assert.equal(retries.filter((r) => r.alreadyAwarded === true).length, 50);
});

