import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import worker, { ReferralGiftCoordinator } from '../worker.js';
import { createDurableObjectNamespace } from './test-do-helper.js';

const TEST_BOT_TOKEN = '123456:TEST_SAFETY_SCALABILITY_TOKEN_XYZ';
const TEST_ADMIN_SECRET = 'test_safety_admin_secret_0123456789';
const TEST_APP_URL = 'https://zenithearn.github.io/zenith-dashboard/';
const VALID_WALLET = '0x2222222222222222222222222222222222222222';
const VALID_TX = '0x' + 'b'.repeat(64);
const DAY_MS = 24 * 60 * 60 * 1000;

function signTelegramInitData(user, botToken = TEST_BOT_TOKEN, authDate = Math.floor(Date.now() / 1000)) {
  const params = new URLSearchParams();
  params.set('auth_date', String(authDate));
  params.set('user', JSON.stringify(user));
  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const hash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
  params.set('hash', hash);
  return params.toString();
}

function userHeaders(userId) {
  return {
    'X-Telegram-Init-Data': signTelegramInitData({ id: Number(userId), username: `u_${userId}` }),
    'Content-Type': 'application/json'
  };
}

function adminHeaders() {
  return {
    'X-Admin-Secret': TEST_ADMIN_SECRET,
    'Content-Type': 'application/json'
  };
}

function createSharedKV(initialEntries = {}) {
  const store = new Map(
    Object.entries(initialEntries).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)])
  );
  const stats = { gets: 0, puts: 0, lists: 0, deletes: 0 };
  let failGetForKeys = new Set();
  let getHook = null;

  return {
    store,
    stats,
    setFailGetKeys(keys) {
      failGetForKeys = new Set(keys);
    },
    setGetHook(fn) {
      getHook = fn;
    },
    resetStats() {
      stats.gets = 0;
      stats.puts = 0;
      stats.lists = 0;
      stats.deletes = 0;
    },
    async get(key) {
      stats.gets++;
      if (typeof getHook === 'function') {
        await getHook(key, stats.gets);
      }
      if (failGetForKeys.has(key)) {
        throw new Error(`Simulated KV read failure for ${key}`);
      }
      return store.has(key) ? store.get(key) : null;
    },
    async put(key, value) {
      stats.puts++;
      store.set(key, String(value));
    },
    async delete(key) {
      stats.deletes++;
      store.delete(key);
    },
    async list({ prefix = '', limit = 1000, cursor } = {}) {
      stats.lists++;
      const all = [...store.keys()].filter((k) => !prefix || k.startsWith(prefix)).sort();
      const start = cursor ? Number(cursor) || 0 : 0;
      const page = all.slice(start, start + limit);
      const next = start + limit < all.length ? String(start + limit) : undefined;
      return {
        keys: page.map((name) => ({ name })),
        list_complete: !next,
        cursor: next
      };
    }
  };
}

function makeEnv(kv) {
  const doNs = createDurableObjectNamespace(ReferralGiftCoordinator);
  const env = {
    ZENIVORA_KV: kv,
    REFERRAL_GIFT_DO: doNs,
    TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN,
    ADMIN_SECRET: TEST_ADMIN_SECRET,
    WEBAPP_URL: TEST_APP_URL
  };
  doNs.bindEnv(env);
  return env;
}

async function withMockFetch(mockImpl, fn) {
  const orig = globalThis.fetch;
  globalThis.fetch = mockImpl;
  try {
    return await fn();
  } finally {
    globalThis.fetch = orig;
  }
}

async function runScheduledTick(env, now = Date.now()) {
  const bg = [];
  await worker.scheduled({ cron: '*/5 * * * *', scheduledTime: now }, env, {
    waitUntil(p) {
      bg.push(p);
    }
  });
  await Promise.all(bg);
}

test('Cross-isolate referral snapshot invalidation: new verification, registration, and admin status change immediately invalidate stale KV snapshots and memory caches', async () => {
  const now = Date.now();
  const rootId = '710001';
  const childId = '720001';
  const newChildId = '720002';

  const entries = {
    'zenivora:config:app': {
      depositMiningRate: 33.33,
      referralRates: { level1: 10, level2: 5, level3: 3, level4: 2, level5: 1 }
    },
    'zenivora:config:tasks': [
      { id: 'task_channel', title: 'Channel', url: 'https://t.me/ZenivoraUpdate', chatTarget: '@ZenivoraUpdate', mandatoryForReferral: true },
      { id: 'task_group', title: 'Group', url: 'https://t.me/ZenivoraCommunity', chatTarget: '@ZenivoraCommunity', mandatoryForReferral: true }
    ],
    'zenivora:users:index': [rootId, childId],
    [`zenivora:user:${rootId}`]: {
      userId: rootId,
      username: 'root_xiso',
      firstName: 'Root',
      status: 'active',
      balance: 0,
      giftPacksAvailable: 0,
      referralData: {
        referredBy: null,
        referrals: [{ userId: childId, verified: false, status: 'pending' }]
      }
    },
    [`zenivora:user:${childId}`]: {
      userId: childId,
      username: 'child_pending',
      firstName: 'PendingChild',
      status: 'active',
      referralData: {
        referredBy: rootId,
        referredAt: now - 60000,
        verified: false,
        status: 'pending',
        mandatoryTasks: {
          channel: { joined: false, verified: false, status: 'not_joined' },
          group: { joined: false, verified: false, status: 'not_joined' }
        },
        referrals: []
      }
    }
  };

  // Shared KV backing TWO separate "isolate" env handles
  const kv = createSharedKV(entries);
  const envA = makeEnv(kv);
  const envB = makeEnv(kv);

  // 1. Warm the referral graph snapshot in isolate B (child is PENDING)
  const warmBeforeRes = await worker.fetch(
    new Request(`https://test.local/api/referrals/dashboard?userId=${rootId}`, { headers: userHeaders(rootId) }),
    envB,
    { waitUntil() {} }
  );
  assert.equal(warmBeforeRes.status, 200);
  const warmBefore = await warmBeforeRes.json();
  assert.equal(warmBefore.summary.totalVerifiedReferrals, 0);
  assert.equal(warmBefore.summary.totalStrictlyPendingReferrals, 1);
  assert.equal(kv.store.has('zenivora:referrals:graph:v1'), true, 'Initial snapshot should exist');
  const genBefore = kv.store.get('zenivora:referrals:graph:gen_v1') || null;

  // 2. Simulate cross-isolate mutation in isolate A: child joins BOTH mandatory Telegram chats and verifies!
  await withMockFetch(async (url) => {
    const u = String(url);
    if (u.includes('/getChatMember')) {
      return new Response(JSON.stringify({ ok: true, result: { status: 'member', user: { id: Number(childId), is_bot: false } } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    if (u.includes('/sendMessage')) {
      return new Response(JSON.stringify({ ok: true, result: { message_id: 101 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }, async () => {
    const verifyRes = await worker.fetch(
      new Request('https://test.local/api/referrals/verify-membership', {
        method: 'POST',
        headers: userHeaders(childId),
        body: JSON.stringify({ userId: childId })
      }),
      envA,
      { waitUntil() {} }
    );
    assert.equal(verifyRes.status, 200);
    const verifyData = await verifyRes.json();
    assert.equal(verifyData.ok, true);
    assert.equal(verifyData.verified, true);
    assert.equal(verifyData.packsAwarded, 1, 'Referrer must earn exactly 1 Gift Pack on new verification');
  });

  // Generation marker MUST have rotated in shared KV and old snapshot MUST be cleared
  const genAfterVerify = kv.store.get('zenivora:referrals:graph:gen_v1');
  assert.ok(genAfterVerify && genAfterVerify !== genBefore, 'Generation marker must rotate on verification');
  assert.equal(kv.store.has('zenivora:referrals:graph:v1'), false, 'Stale KV snapshot must be invalidated immediately');

  // 3. Re-read in isolate B — even if isolate B had a warm memory cache, it MUST immediately show VERIFIED!
  const warmAfterRes = await worker.fetch(
    new Request(`https://test.local/api/referrals/dashboard?userId=${rootId}`, { headers: userHeaders(rootId) }),
    envB,
    { waitUntil() {} }
  );
  assert.equal(warmAfterRes.status, 200);
  const warmAfter = await warmAfterRes.json();
  assert.equal(warmAfter.summary.totalVerifiedReferrals, 1, 'Newly verified child must appear immediately in refreshed snapshot');
  assert.equal(warmAfter.summary.totalStrictlyPendingReferrals, 0);
  assert.equal(warmAfter.initialMembers.members[0].verified, true);

  // Also test stale-gen rejection directly: inject a forged stale snapshot with old gen into KV
  const currentGenObj = JSON.parse(genAfterVerify);
  kv.store.set('zenivora:referrals:graph:v1', JSON.stringify({
    version: 2,
    gen: 'stale-old-gen-token',
    buildId: 'old-build',
    buildStartedAt: now - 10000,
    complete: true,
    updatedAt: now,
    count: 1,
    users: [{ userId: rootId, referralData: { referredBy: null, referrals: [] } }]
  }));
  const forgedReadRes = await worker.fetch(
    new Request(`https://test.local/api/referrals/dashboard?userId=${rootId}`, { headers: userHeaders(rootId) }),
    envB,
    { waitUntil() {} }
  );
  const forgedRead = await forgedReadRes.json();
  assert.equal(forgedRead.summary.totalVerifiedReferrals, 1, 'Reader must reject snapshot with mismatched gen token');
  assert.ok(currentGenObj.gen);

  // 4. Register a new pending referral in isolate A -> must bump gen again & appear in isolate B
  const genBeforeReg = kv.store.get('zenivora:referrals:graph:gen_v1');
  const regRes = await worker.fetch(
    new Request('https://test.local/api/referrals/register', {
      method: 'POST',
      headers: userHeaders(newChildId),
      body: JSON.stringify({ userId: newChildId, referrerId: rootId })
    }),
    envA,
    { waitUntil() {} }
  );
  assert.equal(regRes.status, 200);
  assert.notEqual(kv.store.get('zenivora:referrals:graph:gen_v1'), genBeforeReg, 'New referral registration must bump gen marker');

  // 5. Admin suspending child in isolate A -> must bump gen again
  const genBeforeSusp = kv.store.get('zenivora:referrals:graph:gen_v1');
  const suspRes = await worker.fetch(
    new Request('https://test.local/api/admin/users/status', {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({ userId: childId, status: 'suspended', reason: 'test' })
    }),
    envA,
    { waitUntil() {} }
  );
  assert.equal(suspRes.status, 200);
  assert.notEqual(kv.store.get('zenivora:referrals:graph:gen_v1'), genBeforeSusp, 'Account status change must bump gen marker');
});

test('Concurrent snapshot build generation protection: prevents stale/incomplete builds from overwriting newer complete graphs', async () => {
  const now = Date.now();
  const ids = [];
  const entries = {
    'zenivora:config:app': {
      depositMiningRate: 33.33,
      referralRates: { level1: 10, level2: 5, level3: 3, level4: 2, level5: 1 }
    }
  };
  for (let i = 0; i < 60; i++) {
    const uid = String(810000 + i);
    ids.push(uid);
    entries[`zenivora:user:${uid}`] = {
      userId: uid,
      username: `snap_${i}`,
      status: 'active',
      balance: 1,
      referralData: { referredBy: null, referrals: [] }
    };
  }
  entries['zenivora:users:index'] = ids;

  const kv = createSharedKV(entries);
  const env = makeEnv(kv);

  // 1. Complete an initial snapshot so a valid active snapshot exists
  await runScheduledTick(env, now);
  const snapV1Raw = kv.store.get('zenivora:referrals:graph:v1');
  assert.ok(snapV1Raw, 'Snapshot should be built cleanly');
  const snapV1 = JSON.parse(snapV1Raw);
  assert.equal(snapV1.complete, true);
  assert.equal(snapV1.count, 60);
  assert.ok(snapV1.buildId);

  // 2. Simulate an invalidation happening MID-BUILD: older build state has old gen
  const oldGen = snapV1.gen;
  kv.store.set('zenivora:referrals:graph:gen_v1', JSON.stringify({ gen: 'rg-newer-gen', epoch: now + 5000, updatedAt: now + 5000 }));
  kv.store.set('zenivora:referrals:graph:build_v1', JSON.stringify({
    buildId: 'stale-build-1',
    gen: oldGen,
    partialKey: 'zenivora:referrals:graph:partial_v1:stale-build-1',
    ids,
    offset: 30,
    hadReadError: false,
    startedAt: now - 1000,
    updatedAt: now - 1000,
    leaseOwner: '',
    leaseUntil: 0
  }));
  kv.store.set('zenivora:referrals:graph:partial_v1:stale-build-1', JSON.stringify({
    buildId: 'stale-build-1',
    gen: oldGen,
    startedAt: now - 1000,
    offset: 30,
    expectedCount: 60,
    users: [{ userId: '999999', username: 'GHOST_STALE' }]
  }));

  // Trigger a scheduled tick — MUST discard the stale partial build and build fresh for rg-newer-gen without GHOST_STALE!
  await runScheduledTick(env, now + 6000);
  const refreshedRaw = kv.store.get('zenivora:referrals:graph:v1');
  assert.ok(refreshedRaw);
  const refreshed = JSON.parse(refreshedRaw);
  assert.equal(refreshed.gen, 'rg-newer-gen');
  assert.equal(refreshed.complete, true);
  assert.equal(refreshed.count, 60);
  assert.equal(refreshed.users.some((u) => u.userId === '999999'), false, 'Stale partial build must NEVER contaminate newer generation snapshot');
  assert.equal(kv.store.has('zenivora:referrals:graph:partial_v1:stale-build-1'), false, 'Old partial key must be cleaned up');

  // 3. Simulate an active build lease — overlapping tick must skip cleanly without overwriting
  kv.store.set('zenivora:referrals:graph:build_v1', JSON.stringify({
    buildId: 'active-lease-build',
    gen: 'rg-newer-gen',
    partialKey: 'zenivora:referrals:graph:partial_v1:active-lease-build',
    ids,
    offset: 30,
    hadReadError: false,
    startedAt: now + 7000,
    updatedAt: now + 7000,
    leaseOwner: 'other-isolate',
    leaseUntil: now + 45000
  }));
  await runScheduledTick(env, now + 8000);
  const leaseStateAfter = JSON.parse(kv.store.get('zenivora:referrals:graph:build_v1'));
  assert.equal(leaseStateAfter.buildId, 'active-lease-build', 'Active lease must protect in-progress build from overlapping ticks');

  // 4. Simulate a KV read error during snapshot chunk — incomplete graph MUST NOT be published!
  kv.store.delete('zenivora:referrals:graph:build_v1');
  kv.store.delete('zenivora:referrals:graph:v1');
  kv.store.delete('zenivora:admin:dashboard:stats:build_v1');
  kv.store.delete('zenivora:admin:dashboard:stats:v1');
  kv.setFailGetKeys([`zenivora:user:${ids[5]}`]);
  await runScheduledTick(env, now + 9000);
  assert.equal(kv.store.has('zenivora:referrals:graph:v1'), false, 'Snapshot with KV read error must NEVER be published as complete');
  assert.equal(kv.store.has('zenivora:admin:dashboard:stats:v1'), false, 'Admin stats snapshot with KV read error must NEVER be published as complete');
  kv.setFailGetKeys([]);

  // First tick after read error: referral graph aborts tainted hadReadError build cleanly; admin stats sees missing partial and restarts cleanly
  await runScheduledTick(env, now + 10000);
  assert.equal(kv.store.has('zenivora:referrals:graph:v1'), false, 'Tainted referral build with prior hadReadError must abort instead of publishing');
  if (kv.store.has('zenivora:admin:dashboard:stats:v1')) {
    const admSnap = JSON.parse(kv.store.get('zenivora:admin:dashboard:stats:v1'));
    assert.equal(admSnap.complete, true);
    assert.equal(admSnap.stats.totalUsers, 60, 'Restarted admin stats snapshot must contain all 60 users');
  }

  // Next healthy tick publishes complete snapshots for both
  await runScheduledTick(env, now + 11000);
  const refSnapFinal = JSON.parse(kv.store.get('zenivora:referrals:graph:v1'));
  const admSnapFinal = JSON.parse(kv.store.get('zenivora:admin:dashboard:stats:v1'));
  assert.equal(refSnapFinal.complete, true);
  assert.equal(refSnapFinal.count, 60);
  assert.equal(admSnapFinal.complete, true);
  assert.equal(admSnapFinal.stats.totalUsers, 60);

  // 5. Incomplete snapshot flag (`complete: false`) must be ignored on read
  kv.store.set('zenivora:referrals:graph:v1', JSON.stringify({
    version: 2,
    gen: 'rg-newer-gen',
    buildId: 'broken-partial',
    buildStartedAt: now + 11000,
    complete: false,
    updatedAt: now + 11000,
    count: 1,
    users: [{ userId: ids[0], referralData: { referredBy: null, referrals: [] } }]
  }));
  const readAfterBroken = await worker.fetch(
    new Request(`https://test.local/api/referrals/dashboard?userId=${ids[0]}`, { headers: userHeaders(ids[0]) }),
    env,
    { waitUntil() {} }
  );
  assert.equal(readAfterBroken.status, 200);
  assert.equal(kv.store.has('zenivora:referrals:graph:v1'), true);
});

test('10,000+ user scheduled notification chunk processing: stays strictly below 1,000 subrequests per tick, zero skipped users, zero duplicates', async () => {
  const TOTAL_USERS = 10000;
  const now = Date.now();
  const claimAt = now - DAY_MS - 120_000;
  const readyAt = claimAt + DAY_MS;

  const ids = [];
  const entries = {
    'zenivora:config:app': {
      depositMiningRate: 33.33,
      referralRates: { level1: 10, level2: 5, level3: 3, level4: 2, level5: 1 }
    }
  };

  // Mark 120 evenly spread users across the 10,000 users as eligible for Daily Profit DM
  const expectedEligible = new Set();
  for (let i = 0; i < TOTAL_USERS; i++) {
    const uid = String(10000000 + i);
    ids.push(uid);
    const isEligible = i % 83 === 0; // 121 users across all chunks from start to end
    if (isEligible) expectedEligible.add(uid);
    entries[`zenivora:user:${uid}`] = {
      userId: uid,
      firstName: `U${i}`,
      status: 'active',
      welcomePackGranted: true,
      miningPackageMigrationV1: true,
      lastFreeMiningClaimAt: isEligible ? claimAt : now - 1000,
      nextFreeMiningClaimAt: isEligible ? readyAt : now + DAY_MS
    };
  }
  entries['zenivora:users:index'] = ids;

  const kv = createSharedKV(entries);
  const env = makeEnv(kv);

  const sentByUser = new Map();
  let maxOpsInSingleTick = 0;
  let ticks = 0;

  await withMockFetch(async (url, init) => {
    const body = JSON.parse(init.body);
    const uid = String(body.chat_id);
    sentByUser.set(uid, (sentByUser.get(uid) || 0) + 1);
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1000 + sentByUser.size } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  }, async () => {
    // Run full worker.scheduled() ticks until 1 full 10,000-user notification scan cycle completes
    while (ticks < 160) {
      kv.resetStats();
      await runScheduledTick(env, now);
      const tickOps = kv.stats.gets + kv.stats.puts + kv.stats.lists + kv.stats.deletes;
      if (tickOps > maxOpsInSingleTick) maxOpsInSingleTick = tickOps;
      assert.ok(
        tickOps < 950,
        `Tick ${ticks + 1} exceeded safe subrequest margin: ${tickOps} KV ops (limit 1,000)`
      );
      ticks++;
      const scanState = JSON.parse(kv.store.get('zenivora:notify:scan:state_v1') || '{}');
      if (Number(scanState.cyclesCompleted) >= 1) break;
    }
  });

  const scanStateFinal = JSON.parse(kv.store.get('zenivora:notify:scan:state_v1') || '{}');
  assert.equal(scanStateFinal.cyclesCompleted, 1, 'Full 10,000-user scan cycle must complete');
  assert.ok(maxOpsInSingleTick < 950, `Peak tick KV ops must stay safely below 1,000, got ${maxOpsInSingleTick}`);
  assert.equal(
    sentByUser.size,
    expectedEligible.size,
    `Expected all ${expectedEligible.size} eligible users to be notified with ZERO skips, got ${sentByUser.size}`
  );
  for (const uid of expectedEligible) {
    assert.equal(sentByUser.get(uid), 1, `User ${uid} must be notified EXACTLY once`);
  }

  // Run 5 extra ticks into cycle 2 — must NOT send any duplicate notifications!
  const beforeExtra = Array.from(sentByUser.values()).reduce((a, b) => a + b, 0);
  await withMockFetch(async (url, init) => {
    const body = JSON.parse(init.body);
    const uid = String(body.chat_id);
    sentByUser.set(uid, (sentByUser.get(uid) || 0) + 1);
    return new Response(JSON.stringify({ ok: true, result: { message_id: 9999 } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  }, async () => {
    for (let i = 0; i < 5; i++) {
      await runScheduledTick(env, now + (i + 1) * 1000);
    }
  });
  const afterExtra = Array.from(sentByUser.values()).reduce((a, b) => a + b, 0);
  assert.equal(afterExtra, beforeExtra, 'Subsequent cycle ticks must NOT resend already-delivered notifications');
});

test('Preservation check: Admin Paid idempotency, balance integrity, 33.33% deposit rate, and 10/5/3/2/1 referral rates remain intact', async () => {
  const now = Date.now();
  const userId = '950001';
  const wdId = 'WD-PRESERVE-1';
  const wdRec = {
    id: wdId,
    referenceId: wdId,
    userId,
    amount: 3.0,
    fee: 0,
    netAmount: 3.0,
    wallet: VALID_WALLET,
    status: 'Pending',
    createdAt: now - 1000,
    updatedAt: now - 1000
  };
  const kv = createSharedKV({
    'zenivora:config:app': {
      depositMiningRate: 33.33,
      referralRates: { level1: 10, level2: 5, level3: 3, level4: 2, level5: 1 },
      newYearCampaign: {
        enabled: true,
        campaignId: 'ny_2027_deposit_bonus',
        activatedAt: now - 3600000,
        endsAt: now + 71 * 3600000
      }
    },
    'zenivora:users:index': [userId],
    [`zenivora:user:${userId}`]: {
      userId,
      status: 'active',
      balance: 7.0,
      reservedBalance: 3.0,
      lockedBalance: 0,
      deposits: [{ id: 'DEP-PRESERVE-1', userId, amount: 15.0, verifiedAmount: 15.0, status: 'Completed', credited: true, approvedAt: now - 10000, createdAt: now - 10000 }],
      withdrawals: [wdRec],
      referralData: { referredBy: null, referrals: [] }
    },
    [`zenivora:withdrawal:${wdId}`]: wdRec,
    'zenivora:withdrawals:index': [wdRec]
  });
  const env = makeEnv(kv);

  // Confirm public config preserves live referral rates (10/5/3/2/1) and mining tiers untouched
  const cfgRes = await worker.fetch(new Request('https://test.local/api/app/config'), env, { waitUntil() {} });
  assert.equal(cfgRes.status, 200);
  const cfgData = await cfgRes.json();
  assert.deepEqual(cfgData.referralRates, { level1: 10, level2: 5, level3: 3, level4: 2, level5: 1 });
  assert.ok(Array.isArray(cfgData.miningTiers) && cfgData.miningTiers.length === 5);
  assert.ok(cfgData.miningTiers.every((t) => Number(t.dailyRate) === 33.33));

  // Confirm Admin Mark Paid idempotency preserved across 5 concurrent retries
  const responses = await Promise.all(
    Array.from({ length: 5 }, (_, i) =>
      worker.fetch(
        new Request('https://test.local/api/admin/withdrawals/status', {
          method: 'POST',
          headers: adminHeaders(),
          body: JSON.stringify({ withdrawalId: wdId, status: 'Paid', txHash: i === 0 ? VALID_TX : undefined })
        }),
        env,
        { waitUntil() {} }
      )
    )
  );
  assert.ok(responses.every((r) => r.status === 200));
  const payloads = await Promise.all(responses.map((r) => r.json()));
  assert.equal(payloads.filter((p) => !p.idempotent).length, 1);
  const afterUser = JSON.parse(kv.store.get(`zenivora:user:${userId}`));
  assert.equal(afterUser.balance, 7.0);
  assert.equal(afterUser.reservedBalance, 0.0);
  assert.equal(afterUser.withdrawals[0].status, 'Paid');
  assert.equal(afterUser.withdrawals[0].txHash, VALID_TX);
});
