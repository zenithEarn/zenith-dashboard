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
  REFERRAL_MILESTONE_TASKS,
  countStrictVerifiedDirectReferrals,
  buildReferralMilestoneStatus,
  createReferralGiftReservationRecord,
  hasReferrerRecordedGiftAward
} from './referrals.js';

const TEST_BOT_TOKEN = '123456:TEST_MILESTONE_BOT_TOKEN_ABCDEF';
const TEST_ADMIN_SECRET = 'test_milestone_admin_secret_1234567890';
const ADMIN_ID = '9990001';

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

function createSharedKV(initialEntries = {}, { readDelayMs = 0, writeDelayMs = 0, putHook = null } = {}) {
  const store = new Map(Object.entries(initialEntries));
  const putLog = [];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  return {
    store,
    putLog,
    async get(key) {
      if (readDelayMs > 0) await sleep(readDelayMs);
      return store.has(key) ? store.get(key) : null;
    },
    async put(key, value) {
      if (typeof putHook === 'function') await putHook(key, value, store);
      if (writeDelayMs > 0) await sleep(writeDelayMs);
      putLog.push({ key, ts: Date.now() });
      store.set(key, String(value));
    },
    async delete(key) {
      store.delete(key);
    },
    async list({ prefix = '', cursor } = {}) {
      const keys = [...store.keys()]
        .filter((k) => !prefix || k.startsWith(prefix))
        .sort()
        .map((name) => ({ name }));
      return { keys, list_complete: true, cursor: undefined };
    }
  };
}

let isoCounter = 0;
async function loadWorkerIsolate(tag) {
  isoCounter += 1;
  const mod = await import(`../worker.js?milestone_iso=${encodeURIComponent(tag)}_${isoCounter}_${Date.now()}`);
  return mod.default;
}

async function withMockTelegramFetch(fn, { delayMs = 2 } = {}) {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const s = String(url || '');
    if (s.includes('api.telegram.org') && s.includes('getChatMember')) {
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      const parsedUrl = new URL(s);
      const uid = Number(parsedUrl.searchParams.get('user_id') || 1);
      return new Response(JSON.stringify({ ok: true, result: { status: 'member', user: { id: uid, is_bot: false } } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    if (s.includes('api.telegram.org') && s.includes('sendMessage')) {
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    return origFetch(url, opts);
  };
  try {
    return await fn();
  } finally {
    globalThis.fetch = origFetch;
  }
}

function makeBaseTasksSeed() {
  return JSON.stringify([
    { id: 'task_channel', title: 'Channel', url: 'https://t.me/ZenivoraUpdate', chatTarget: '@ZenivoraUpdate', verificationType: 'telegram_channel', reward: 0.01, enabled: true },
    { id: 'task_group', title: 'Group', url: 'https://t.me/ZenivoraCommunity', chatTarget: '@ZenivoraCommunity', verificationType: 'telegram_group', reward: 0.01, enabled: true }
  ]);
}

function makePendingUser(userId, referrerId, overrides = {}) {
  const now = Date.now();
  return {
    userId: String(userId),
    username: `u${userId}`,
    firstName: `User${userId}`,
    status: 'active',
    balance: 0,
    totalEarned: 0,
    referralEarnings: 0,
    giftPacksAvailable: 0,
    giftPackStats: { welcomePackGranted: true, totalAwarded: 0, totalOpened: 0, awardedReferralIds: [], dailyOpenCount: 0, dailyOpenUtcDate: '' },
    referralData: {
      referredBy: String(referrerId),
      referredAt: now - 5000,
      verified: false,
      status: 'pending',
      verifiedAt: null,
      packAwarded: false,
      commissionEligible: false,
      mandatoryTasks: {
        channel: { joined: false, verified: false, status: 'not_joined' },
        group: { joined: false, verified: false, status: 'not_joined' }
      },
      referrals: []
    },
    tasks: {},
    claimedTasks: [],
    rewardHistory: [],
    security: { telegramIsBot: false, riskLevel: 'LOW', blockedByRisk: false },
    ...overrides
  };
}

function makeStrictVerifiedChild(userId, parentId, overrides = {}) {
  const now = Date.now();
  return {
    userId: String(userId),
    username: `v${userId}`,
    status: 'active',
    security: { telegramIsBot: false, blockedByRisk: false, ...(overrides.security || {}) },
    referralData: {
      referredBy: String(parentId),
      referredAt: now - 10000,
      verified: true,
      status: 'verified',
      verifiedAt: now - 5000,
      commissionEligible: true,
      packAwarded: true,
      mandatoryTasks: {
        channel: { joined: true, verified: true, status: 'verified', telegramStatus: 'member', checkedAt: now - 5000 },
        group: { joined: true, verified: true, status: 'verified', telegramStatus: 'member', checkedAt: now - 5000 }
      },
      ...(overrides.referralData || {})
    },
    ...(overrides.root || {})
  };
}

function seedReferrerAndManyChildren(referrerId, childIds, referrerOverrides = {}) {
  const entries = {
    'zenivora:tasks:config': makeBaseTasksSeed(),
    [`zenivora:user:${referrerId}`]: JSON.stringify({
      userId: String(referrerId),
      username: `ref_${referrerId}`,
      firstName: 'Referrer',
      status: 'active',
      balance: 12.34,
      totalEarned: 15.0,
      referralEarnings: 3.5,
      miningPower: 0,
      wallet: 'TExistingWallet123',
      giftPacksAvailable: 2,
      totalReferrals: 1,
      giftPackStats: {
        welcomePackGranted: true,
        totalAwarded: 2,
        totalOpened: 0,
        awardedReferralIds: ['999999'],
        dailyOpenCount: 0,
        dailyOpenUtcDate: ''
      },
      referralData: {
        referredBy: null,
        referrals: childIds.map((cid) => ({
          userId: String(cid),
          username: `u${cid}`,
          verified: false,
          status: 'pending',
          verifiedAt: null,
          packAwarded: false
        }))
      },
      tasks: {},
      claimedTasks: [],
      rewardHistory: [],
      security: { telegramIsBot: false, riskLevel: 'LOW', blockedByRisk: false },
      ...referrerOverrides
    })
  };
  for (const cid of childIds) {
    entries[`zenivora:user:${cid}`] = JSON.stringify(makePendingUser(cid, referrerId));
  }
  return entries;
}

function callVerifyMembership(w, env, userId, idx = 1) {
  const initData = signTelegramInitData({ id: Number(userId), first_name: `U${userId}`, is_bot: false });
  return w.fetch(new Request('https://zenivora.example/api/referrals/verify-membership', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Telegram-Init-Data': initData,
      'CF-Connecting-IP': `198.51.100.${(idx % 200) + 1}`,
      'X-Zenivora-Device-Id': `dev_multi_${userId}_${idx}`
    },
    body: JSON.stringify({ userId: String(userId), initData })
  }), env);
}

function callReconcile(w, env, body = { dryRun: false }) {
  return w.fetch(new Request('https://zenivora.example/api/admin/referrals/reconcile-pending', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${TEST_ADMIN_SECRET}`,
      'X-Admin-Id': ADMIN_ID
    },
    body: JSON.stringify({ dryRun: false, cursor: 0, batchSize: 150, ...body })
  }), env);
}

function callTaskClaim(w, env, userId, body = {}) {
  const initData = signTelegramInitData({ id: Number(userId), first_name: `U${userId}`, is_bot: false });
  return w.fetch(new Request('https://zenivora.example/api/tasks/claim', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Telegram-Init-Data': initData
    },
    body: JSON.stringify({ userId: String(userId), initData, ...body })
  }), env);
}

function callTaskStatus(w, env, userId) {
  const initData = signTelegramInitData({ id: Number(userId), first_name: `U${userId}`, is_bot: false });
  return w.fetch(new Request(`https://zenivora.example/api/tasks/status?userId=${encodeURIComponent(userId)}`, {
    method: 'GET',
    headers: { 'X-Telegram-Init-Data': initData }
  }), env);
}

// =========================================================================
// PART A TESTS: P0 PER-REFERRER SERIALIZATION & P1 STALE-LEASE FENCING
// =========================================================================

for (const count of [2, 10, 50, 100]) {
  test(`P0 Per-Referrer DO: ${count} simultaneous DIFFERENT referrals under SAME referrer lose ZERO Gift Packs or IDs`, async () => {
    const referrerId = String(80000 + count * 1000);
    const childIds = Array.from({ length: count }, (_, i) => String(80001 + count * 1000 + i));
    const kv = createSharedKV(seedReferrerAndManyChildren(referrerId, childIds), { readDelayMs: 1, writeDelayMs: 2 });
    const sharedDO = createDurableObjectNamespace(ReferralGiftCoordinator);
    const isolateCount = Math.min(count, 5);
    const isolates = [];
    for (let i = 0; i < isolateCount; i++) {
      isolates.push(await loadWorkerIsolate(`p0_${count}_${i}`));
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
      const results = await Promise.all(
        childIds.map((cid, idx) => callVerifyMembership(isolates[idx % isolates.length], env, cid, idx))
      );
      for (const res of results) {
        assert.equal(res.status, 200, `Expected 200 for distinct child verification, got ${res.status}`);
      }
    }, { delayMs: 1 });

    const referrer = JSON.parse(kv.store.get(`zenivora:user:${referrerId}`));
    assert.equal(referrer.giftPacksAvailable, 2 + count, 'Every distinct child must credit exactly +1 pack with zero lost updates');
    assert.equal(referrer.giftPackStats.totalAwarded, 2 + count);
    const awardedSet = new Set(referrer.giftPackStats.awardedReferralIds.map(String));
    assert.equal(awardedSet.size, 1 + count, 'All pre-existing + new referral IDs must be preserved uniquely');
    assert.ok(awardedSet.has('999999'), 'Pre-existing awardedReferralIds must remain intact');
    for (const cid of childIds) {
      assert.ok(awardedSet.has(cid), `Missing awardedReferralId ${cid}`);
      const child = JSON.parse(kv.store.get(`zenivora:user:${cid}`));
      assert.equal(child.referralData.verified, true);
      assert.equal(sharedDO._inspect(`ref_gift:${cid}`).record.status, 'completed');
    }
    assert.equal(referrer.balance, 12.34, 'Unrelated balance must remain untouched');
    assert.equal(referrer.wallet, 'TExistingWallet123', 'Unrelated wallet must remain untouched');
    assert.equal(referrer.totalReferrals, count, 'totalReferrals must converge to exact verified count');
  });
}

test('P0 Per-Referrer DO: simultaneous verify-membership + admin reconcile + totalReferrals + unrelated patch preserve ALL state', async () => {
  const referrerId = '91001';
  const childIds = Array.from({ length: 12 }, (_, i) => String(91010 + i));
  const kv = createSharedKV(seedReferrerAndManyChildren(referrerId, childIds), { readDelayMs: 1, writeDelayMs: 2 });
  const sharedDO = createDurableObjectNamespace(ReferralGiftCoordinator);
  const isoA = await loadWorkerIsolate('mixA');
  const isoB = await loadWorkerIsolate('mixB');
  const env = {
    ZENIVORA_KV: kv,
    REFERRAL_GIFT_DO: sharedDO,
    TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN,
    ADMIN_SECRET: TEST_ADMIN_SECRET,
    ADMIN_TELEGRAM_IDS: ADMIN_ID
  };
  sharedDO.bindEnv(env);

  const refStub = sharedDO.get(sharedDO.idFromName(`referrer:${referrerId}`));
  const doPost = (p, body) => refStub.fetch(new Request(`https://referral-gift-coordinator.internal${p}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  }));

  await withMockTelegramFetch(async () => {
    await Promise.all([
      ...childIds.map((cid, idx) => callVerifyMembership(idx % 2 === 0 ? isoA : isoB, env, cid, idx)),
      callReconcile(isoB, env, { dryRun: false }),
      doPost('/referrer/update-total-referrals', { referrerId, totalReferrals: 5 }),
      doPost('/referrer/apply-patch', { referrerId, patch: { wallet: 'TPatchedWallet999', username: 'ref_updated_91001' } })
    ]);
  }, { delayMs: 1 });

  const referrer = JSON.parse(kv.store.get(`zenivora:user:${referrerId}`));
  assert.equal(referrer.giftPacksAvailable, 2 + childIds.length);
  assert.equal(referrer.giftPackStats.totalAwarded, 2 + childIds.length);
  assert.equal(new Set(referrer.giftPackStats.awardedReferralIds.map(String)).size, 1 + childIds.length);
  assert.equal(referrer.wallet, 'TPatchedWallet999', 'Concurrent unrelated wallet patch must not be lost');
  assert.equal(referrer.username, 'ref_updated_91001', 'Concurrent unrelated username patch must not be lost');
  assert.equal(referrer.balance, 12.34);
  assert.ok(referrer.referralData.referrals.every((r) => r.verified === true));
});

test('P1 Stale-Lease Fencing: reclaimed epoch rejects stale claimToken/epoch BEFORE writing anything to KV', async () => {
  const referrerId = '92001';
  const referredId = '92002';
  const kv = createSharedKV(seedReferrerAndManyChildren(referrerId, [referredId]));
  const baseDO = createDurableObjectNamespace(ReferralGiftCoordinator);
  const env = {
    ZENIVORA_KV: kv,
    REFERRAL_GIFT_DO: baseDO,
    TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN,
    ADMIN_SECRET: TEST_ADMIN_SECRET,
    ADMIN_TELEGRAM_IDS: ADMIN_ID
  };
  baseDO.bindEnv(env);

  const refGiftStub = baseDO.get(baseDO.idFromName(`ref_gift:${referredId}`));
  const referrerStub = baseDO.get(baseDO.idFromName(`referrer:${referrerId}`));
  const post = async (stub, p, body) => {
    const res = await stub.fetch(new Request(`https://referral-gift-coordinator.internal${p}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }));
    return { status: res.status, data: await res.json() };
  };

  // 1. Worker #1 acquires lease at epoch 1 (old timestamp so it can expire)
  const t0 = Date.now() - (REFERRAL_GIFT_LEASE_MS + 5000);
  const claim1 = await post(refGiftStub, '/claim', {
    referrerId,
    referredId,
    claimToken: 'token-stale-1',
    now: t0,
    source: 'worker1'
  });
  assert.equal(claim1.data.allowed, true);
  assert.equal(claim1.data.epoch, 1);

  // 2. While Worker #1 is paused, Worker #2 reclaims the expired lease -> epoch 2
  const claim2 = await post(refGiftStub, '/reconcile-stale', {
    referrerId,
    referredId,
    claimToken: 'token-fresh-2',
    now: Date.now(),
    source: 'worker2',
    rewardAlreadyPresent: false,
    staleMs: REFERRAL_GIFT_LEASE_MS
  });
  assert.equal(claim2.data.allowed, true);
  assert.equal(claim2.data.epoch, 2);

  // 3. Stale Worker #1 wakes up -> verify-lease, apply-gift-award, commit, release ALL reject without ANY KV writes!
  const putsBeforeStale = kv.putLog.length;
  const verifyStale = await post(refGiftStub, '/verify-lease', { claimToken: 'token-stale-1', epoch: 1 });
  assert.equal(verifyStale.data.active, false);
  assert.equal(verifyStale.data.error, 'STALE_CLAIM_TOKEN');

  const applyStale = await post(referrerStub, '/referrer/apply-gift-award', {
    referrerId,
    referredId,
    claimToken: 'token-stale-1',
    epoch: 1,
    source: 'worker1',
    now: Date.now(),
    operation: { type: 'verify_membership', membershipResult: { channel: { ok: true, joined: true, telegramStatus: 'member' }, group: { ok: true, joined: true, telegramStatus: 'member' } } }
  });
  assert.equal(applyStale.status, 409);
  assert.equal(applyStale.data.error, 'STALE_CLAIM_TOKEN');
  assert.equal(kv.putLog.length, putsBeforeStale, 'Stale caller must perform ZERO KV writes');

  const commitStale = await post(refGiftStub, '/commit', { claimToken: 'token-stale-1', epoch: 1, packsAwarded: 1, allowRecovery: false });
  assert.equal(commitStale.status, 409);
  assert.equal(commitStale.data.error, 'STALE_CLAIM_TOKEN');

  const releaseStale = await post(refGiftStub, '/release', { claimToken: 'token-stale-1', epoch: 1 });
  assert.equal(releaseStale.data.released, false, 'Stale release must never delete active epoch-2 lease');

  // 4. Fresh Worker #2 (epoch 2) succeeds and awards EXACT 1 pack!
  const applyFresh = await post(referrerStub, '/referrer/apply-gift-award', {
    referrerId,
    referredId,
    claimToken: 'token-fresh-2',
    epoch: 2,
    source: 'worker2',
    now: Date.now(),
    operation: { type: 'verify_membership', membershipResult: { channel: { ok: true, joined: true, telegramStatus: 'member' }, group: { ok: true, joined: true, telegramStatus: 'member' } } }
  });
  assert.equal(applyFresh.status, 200);
  assert.equal(applyFresh.data.packsAwarded, 1);

  const commitFresh = await post(refGiftStub, '/commit', { claimToken: 'token-fresh-2', epoch: 2, packsAwarded: 1 });
  assert.equal(commitFresh.status, 200);

  const referrer = JSON.parse(kv.store.get(`zenivora:user:${referrerId}`));
  assert.equal(referrer.giftPacksAvailable, 3, '2 pre-existing + 1 fresh award only');
  assert.equal(hasReferrerRecordedGiftAward(referrer, referredId), true);
  assert.equal(baseDO._inspect(`ref_gift:${referredId}`).record.status, 'completed');
  assert.equal(baseDO._inspect(`ref_gift:${referredId}`).record.epoch, 2);
});

// =========================================================================
// PART B TESTS: LEVEL-1 VERIFIED REFERRAL MILESTONE TASKS (50 -> $0.50, 100 -> $1.00)
// =========================================================================

test('Strict Level-1 counter excludes L2-L5, pending, single-chat, orphan, duplicate, self, suspended, bot, and fake referrals', () => {
  const parentId = '50000';
  const validDirect = Array.from({ length: 50 }, (_, i) => makeStrictVerifiedChild(String(50100 + i), parentId));
  const l2Children = Array.from({ length: 10 }, (_, i) => makeStrictVerifiedChild(String(52000 + i), '50100'));
  const l3Children = Array.from({ length: 5 }, (_, i) => makeStrictVerifiedChild(String(52100 + i), '52000'));
  const invalidDirect = [
    // Pending
    makeStrictVerifiedChild('53001', parentId, { referralData: { verified: false, status: 'pending' } }),
    // Reverification required
    makeStrictVerifiedChild('53002', parentId, { referralData: { status: 'reverification_required' } }),
    // Rejected risk
    makeStrictVerifiedChild('53003', parentId, { referralData: { status: 'rejected_risk', blockedByRisk: true } }),
    // Channel only (group not joined)
    makeStrictVerifiedChild('53004', parentId, {
      referralData: {
        mandatoryTasks: {
          channel: { joined: true, verified: true, status: 'verified' },
          group: { joined: false, verified: false, status: 'not_joined' }
        }
      }
    }),
    // Group only (channel not joined)
    makeStrictVerifiedChild('53005', parentId, {
      referralData: {
        mandatoryTasks: {
          channel: { joined: false, verified: false, status: 'not_joined' },
          group: { joined: true, verified: true, status: 'verified' }
        }
      }
    }),
    // Suspended user
    makeStrictVerifiedChild('53006', parentId, { root: { status: 'suspended' } }),
    // Bot account
    makeStrictVerifiedChild('53007', parentId, { security: { telegramIsBot: true } }),
    // Self referral
    makeStrictVerifiedChild(parentId, parentId),
    // Different referredBy parent
    makeStrictVerifiedChild('53008', '99999'),
    // Fake flag
    makeStrictVerifiedChild('53009', parentId, { referralData: { fake: true } }),
    // Duplicate copy of valid child 50100
    makeStrictVerifiedChild('50100', parentId)
  ];

  const parent = {
    userId: parentId,
    status: 'active',
    referralData: {
      referredBy: null,
      referrals: [
        // Orphan/deleted entries (no user objects!)
        { userId: '54001', verified: true, status: 'verified', packAwarded: true, verifiedAt: Date.now() },
        { userId: '54002', verified: true, status: 'verified', packAwarded: true, verifiedAt: Date.now() },
        // Duplicate valid entry
        { userId: '50100', verified: true, status: 'verified' },
        { userId: '50100', verified: true, status: 'verified' },
        // Self entry
        { userId: parentId, verified: true, status: 'verified' }
      ]
    }
  };

  const count = countStrictVerifiedDirectReferrals(parentId, [parent, ...validDirect, ...l2Children, ...l3Children, ...invalidDirect]);
  assert.equal(count, 50, 'Must count ONLY the 50 strict valid verified Level-1 direct referrals');

  const ms = buildReferralMilestoneStatus(parent, [parent, ...validDirect, ...l2Children, ...l3Children, ...invalidDirect]);
  assert.equal(ms.verifiedDirectReferralCount, 50);
  assert.equal(ms.milestones.task_ref_50.eligible, true);
  assert.equal(ms.milestones.task_ref_50.reward, 0.50);
  assert.equal(ms.milestones.task_ref_100.eligible, false);
  assert.equal(ms.milestones.task_ref_100.reward, 1.00);
});

function buildMilestoneKV(parentId, validCount, { extraUsers = [], parentOverrides = {} } = {}) {
  const kvObj = {
    'zenivora:tasks:config': makeBaseTasksSeed()
  };
  const validChildren = Array.from({ length: validCount }, (_, i) =>
    makeStrictVerifiedChild(String(Number(parentId) + 1000 + i), parentId)
  );
  for (const child of [...validChildren, ...extraUsers]) {
    kvObj[`zenivora:user:${child.userId}`] = JSON.stringify(child);
  }
  kvObj[`zenivora:user:${parentId}`] = JSON.stringify({
    userId: String(parentId),
    username: `mile_${parentId}`,
    status: 'active',
    balance: 2.0,
    totalEarned: 5.0,
    referralEarnings: 1.25,
    giftPacksAvailable: 4,
    giftPackStats: { welcomePackGranted: true, totalAwarded: 4, totalOpened: 0, awardedReferralIds: ['111'], dailyOpenCount: 0, dailyOpenUtcDate: '' },
    referralData: {
      referredBy: null,
      referrals: [
        { userId: '999888', verified: true, status: 'verified', packAwarded: true, verifiedAt: Date.now() }, // orphan
        ...validChildren.map((c) => ({ userId: c.userId, verified: true, status: 'verified', packAwarded: true, verifiedAt: Date.now() }))
      ]
    },
    tasks: { task_channel: { verified: true, claimed: true }, task_group: { verified: true, claimed: true } },
    claimedTasks: ['task_channel', 'task_group'],
    rewardHistory: [],
    security: { telegramIsBot: false, riskLevel: 'LOW', blockedByRisk: false },
    ...parentOverrides
  });
  return createSharedKV(kvObj);
}

test('Worker Milestone Boundaries: 49 rejected, 50 claims $0.50, 99 rejected for 100, 100 claims $1.00 independently ($1.50 total)', async () => {
  // 49 valid + L2 + pending + single-chat -> MUST REJECT task_ref_50
  const kv49 = buildMilestoneKV('60001', 49, {
    extraUsers: [
      makeStrictVerifiedChild('62001', '61000'), // L2
      makeStrictVerifiedChild('62002', '62001'), // L3
      makeStrictVerifiedChild('62003', '60001', { referralData: { verified: false, status: 'pending' } }),
      makeStrictVerifiedChild('62004', '60001', {
        referralData: { mandatoryTasks: { channel: { joined: true, verified: true }, group: { joined: false, verified: false } } }
      })
    ]
  });
  const do49 = createDurableObjectNamespace(ReferralGiftCoordinator);
  const env49 = { ZENIVORA_KV: kv49, REFERRAL_GIFT_DO: do49, TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN };
  do49.bindEnv(env49);

  const st49 = await (await callTaskStatus(worker, env49, '60001')).json();
  assert.equal(st49.verifiedDirectReferralCount, 49);
  assert.equal(st49.referralMilestones.task_ref_50.eligible, false);
  assert.equal(st49.referralMilestones.task_ref_100.eligible, false);

  const claim49 = await callTaskClaim(worker, env49, '60001', {
    taskId: 'task_ref_50',
    // Forged frontend fields MUST be ignored!
    verifiedDirectReferralCount: 999,
    reward: 500,
    status: 'verified',
    claimed: false
  });
  assert.equal(claim49.status, 400);
  const claim49Json = await claim49.json();
  assert.equal(claim49Json.error, 'MILESTONE_NOT_REACHED');
  assert.equal(JSON.parse(kv49.store.get('zenivora:user:60001')).balance, 2.0);

  // Add 1 valid child -> 50 total! task_ref_50 succeeds (+$0.50), task_ref_100 still rejected
  kv49.store.set('zenivora:user:69999', JSON.stringify(makeStrictVerifiedChild('69999', '60001')));
  const claim50 = await callTaskClaim(worker, env49, '60001', {
    taskId: 'task_ref_50',
    reward: 999.99 // forged reward ignored!
  });
  assert.equal(claim50.status, 200);
  const claim50Json = await claim50.json();
  assert.equal(claim50Json.claimed, true);
  assert.equal(claim50Json.reward, 0.50);
  assert.equal(claim50Json.newBalance, 2.50);

  // 99 valid -> task_ref_100 MUST reject
  const kv99 = buildMilestoneKV('65001', 99);
  const do99 = createDurableObjectNamespace(ReferralGiftCoordinator);
  const env99 = { ZENIVORA_KV: kv99, REFERRAL_GIFT_DO: do99, TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN };
  do99.bindEnv(env99);
  const claim99 = await callTaskClaim(worker, env99, '65001', { taskId: 'task_ref_100' });
  assert.equal(claim99.status, 400);
  assert.equal((await claim99.json()).error, 'MILESTONE_NOT_REACHED');

  // 100 valid -> BOTH independent milestones claimable for exact $1.50 total!
  const kv100 = buildMilestoneKV('66001', 100);
  const do100 = createDurableObjectNamespace(ReferralGiftCoordinator);
  const env100 = { ZENIVORA_KV: kv100, REFERRAL_GIFT_DO: do100, TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN };
  do100.bindEnv(env100);

  const c100 = await (await callTaskClaim(worker, env100, '66001', { taskId: 'task_ref_100' })).json();
  assert.equal(c100.claimed, true);
  assert.equal(c100.reward, 1.00);
  assert.equal(c100.newBalance, 3.00);

  const c50 = await (await callTaskClaim(worker, env100, '66001', { taskId: 'task_ref_50' })).json();
  assert.equal(c50.claimed, true);
  assert.equal(c50.reward, 0.50);
  assert.equal(c50.newBalance, 3.50);

  const user100 = JSON.parse(kv100.store.get('zenivora:user:66001'));
  assert.equal(user100.balance, 3.50);
  assert.equal(user100.totalEarned, 6.50);
  assert.equal(user100.referralEarnings, 1.25, 'Referral commission earnings untouched');
  assert.equal(user100.giftPacksAvailable, 4, 'Gift Packs untouched');
  assert.equal(user100.rewardHistory.filter((r) => r.type === 'task_milestone').length, 2);
});

test('Worker Milestones: 50 concurrent duplicate claims credit exact once, cross-user spoof blocked, crash recovery preserves state', async () => {
  const userId = '67001';
  const kv = buildMilestoneKV(userId, 100);
  const sharedDO = createDurableObjectNamespace(ReferralGiftCoordinator);
  const isolates = [await loadWorkerIsolate('mIso1'), await loadWorkerIsolate('mIso2'), await loadWorkerIsolate('mIso3')];
  const env = { ZENIVORA_KV: kv, REFERRAL_GIFT_DO: sharedDO, TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN };
  sharedDO.bindEnv(env);

  // Cross-user spoof must be blocked with 403
  const victimInit = signTelegramInitData({ id: 77777, is_bot: false });
  const spoofRes = await worker.fetch(new Request('https://zenivora.example/api/tasks/claim', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': victimInit },
    body: JSON.stringify({ userId, taskId: 'task_ref_50', initData: victimInit })
  }), env);
  assert.equal(spoofRes.status, 403);

  // 50 simultaneous claims across 3 isolates (25x task_ref_50 + 25x task_ref_100)
  const reqs = [];
  for (let i = 0; i < 50; i++) {
    const taskId = i % 2 === 0 ? 'task_ref_50' : 'task_ref_100';
    reqs.push(callTaskClaim(isolates[i % isolates.length], env, userId, { taskId, reward: 9999 }));
  }
  const responses = await Promise.all(reqs);
  let totalCredited = 0;
  for (const res of responses) {
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.claimed, true);
    totalCredited += Number(json.reward) || 0;
  }
  assert.equal(Math.round(totalCredited * 100) / 100, 1.50, 'Total credited across 50 concurrent claims must be exact $1.50');

  // Repeated retries credit 0
  const retry50 = await (await callTaskClaim(isolates[0], env, userId, { taskId: 'task_ref_50' })).json();
  const retry100 = await (await callTaskClaim(isolates[1], env, userId, { taskId: 'task_ref_100' })).json();
  assert.equal(retry50.alreadyClaimed, true);
  assert.equal(retry50.reward, 0);
  assert.equal(retry100.alreadyClaimed, true);
  assert.equal(retry100.reward, 0);

  // Crash recovery: simulate DO marker left `reserved` AFTER user state was already credited
  sharedDO._seedRaw(`referrer:${userId}`, 'milestone_claim:task_ref_50', {
    status: 'reserved',
    userId,
    taskId: 'task_ref_50',
    claimToken: 'crashed-mid-commit',
    epoch: 9,
    reservedAt: Date.now() - 120000
  });
  const recovered = await (await callTaskClaim(isolates[2], env, userId, { taskId: 'task_ref_50' })).json();
  assert.equal(recovered.alreadyClaimed, true);
  assert.equal(recovered.reward, 0);
  assert.equal(sharedDO._inspect(`referrer:${userId}`)['milestone_claim:task_ref_50'].status, 'completed');

  const finalUser = JSON.parse(kv.store.get(`zenivora:user:${userId}`));
  assert.equal(finalUser.balance, 3.50);
  assert.equal(finalUser.rewardHistory.filter((r) => r.id === `TASK_MILE:task_ref_50:${userId}`).length, 1);
  assert.equal(finalUser.rewardHistory.filter((r) => r.id === `TASK_MILE:task_ref_100:${userId}`).length, 1);

  // Fail closed when REFERRAL_GIFT_DO is unbound
  const unboundRes = await callTaskClaim(worker, { ZENIVORA_KV: kv, TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN }, userId, { taskId: 'task_ref_50' });
  assert.equal(unboundRes.status, 503);
  assert.equal((await unboundRes.json()).error, 'ATOMIC_COORDINATOR_UNAVAILABLE');
});

test('Express server.js parity: milestone tasks reject 49, claim 50 (+$0.50), reject 99, claim 100 (+$1.00), block duplicates', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zenivora-mile-exp-'));
  const port = 3400 + Math.floor(Math.random() * 500);
  const parentId = '70001';

  const db = {
    'zenivora:tasks:config': JSON.parse(makeBaseTasksSeed())
  };
  for (let i = 0; i < 49; i++) {
    const child = makeStrictVerifiedChild(String(71000 + i), parentId);
    db[`zenivora:user:${child.userId}`] = child;
  }
  db[`zenivora:user:${parentId}`] = {
    userId: parentId,
    username: 'exp_parent',
    status: 'active',
    balance: 1.0,
    totalEarned: 1.0,
    referralEarnings: 0.5,
    giftPacksAvailable: 2,
    giftPackStats: { welcomePackGranted: true, totalAwarded: 2, totalOpened: 0, awardedReferralIds: [], dailyOpenCount: 0, dailyOpenUtcDate: '' },
    referralData: { referredBy: null, referrals: [] },
    tasks: {},
    claimedTasks: [],
    rewardHistory: [],
    security: { telegramIsBot: false, riskLevel: 'LOW', blockedByRisk: false }
  };
  const dbPath = path.join(tmpDir, 'user_store_db.json');
  fs.writeFileSync(dbPath, JSON.stringify(db, null, 2));

  const stderrBuf = [];
  const childProc = spawn(process.execPath, [path.resolve('server.js')], {
    cwd: tmpDir,
    env: {
      ...process.env,
      PORT: String(port),
      ZENIVORA_DB_FILE: dbPath,
      TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN,
      NODE_ENV: 'production'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  childProc.stderr.on('data', (d) => stderrBuf.push(String(d)));

  const stdoutBuf = [];
  childProc.stdout.on('data', (d) => stdoutBuf.push(String(d)));

  try {
    const initData = signTelegramInitData({ id: Number(parentId), first_name: 'ExpParent', is_bot: false });
    // Wait for server boot
    let ready = false;
    let lastErr = '';
    for (let i = 0; i < 60; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/api/tasks/status?userId=${parentId}`, {
          headers: { 'X-Telegram-Init-Data': initData }
        });
        if (r.ok) { ready = true; break; }
        lastErr = `HTTP ${r.status}: ${(await r.text()).slice(0, 160)}`;
      } catch (e) {
        lastErr = String(e?.message || e);
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.ok(ready, `Express test server failed to start (port=${port}, lastErr=${lastErr}, stdout=${stdoutBuf.join('')}, stderr=${stderrBuf.join('')})`);

    const postClaim = (body) => fetch(`http://127.0.0.1:${port}/api/tasks/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': initData },
      body: JSON.stringify({ userId: parentId, initData, ...body })
    });

    // 49 rejected
    const r49 = await postClaim({ taskId: 'task_ref_50', verifiedDirectReferralCount: 100, reward: 999 });
    assert.equal(r49.status, 400);
    assert.equal((await r49.json()).error, 'MILESTONE_NOT_REACHED');

    // Add 1 -> 50 succeeds (+$0.50)
    const curDb = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
    curDb[`zenivora:user:71049`] = makeStrictVerifiedChild('71049', parentId);
    fs.writeFileSync(dbPath, JSON.stringify(curDb, null, 2));

    const r50 = await postClaim({ taskId: 'task_ref_50', reward: 999 });
    assert.equal(r50.status, 200);
    const j50 = await r50.json();
    assert.equal(j50.reward, 0.50);
    assert.equal(j50.newBalance, 1.50);

    // Duplicate claim -> 0 extra credit
    const r50Dup = await (await postClaim({ taskId: 'task_ref_50' })).json();
    assert.equal(r50Dup.alreadyClaimed, true);
    assert.equal(r50Dup.reward, 0);

    // Add 49 -> 99 rejected for 100
    const curDb2 = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
    for (let i = 50; i < 99; i++) {
      curDb2[`zenivora:user:${71000 + i}`] = makeStrictVerifiedChild(String(71000 + i), parentId);
    }
    fs.writeFileSync(dbPath, JSON.stringify(curDb2, null, 2));
    const r99 = await postClaim({ taskId: 'task_ref_100' });
    assert.equal(r99.status, 400);

    // Add 1 -> 100 succeeds (+$1.00)
    const curDb3 = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
    curDb3[`zenivora:user:71099`] = makeStrictVerifiedChild('71099', parentId);
    fs.writeFileSync(dbPath, JSON.stringify(curDb3, null, 2));
    const r100 = await postClaim({ taskId: 'task_ref_100' });
    assert.equal(r100.status, 200);
    const j100 = await r100.json();
    assert.equal(j100.reward, 1.00);
    assert.equal(j100.newBalance, 2.50);
    assert.equal(j100.verifiedDirectReferralCount, 100);
  } finally {
    childProc.kill('SIGTERM');
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('UI check: index.html includes all three milestone cards, progress bars, day theme rules, and BUILTIN_REFERRAL_MILESTONES', () => {
  const html = fs.readFileSync(path.resolve('index.html'), 'utf8');
  for (const token of [
    'id="card-task_ref_50"',
    'id="card-task_ref_100"',
    'id="card-task_ref_200"',
    'id="count-task_ref_50"',
    'id="count-task_ref_100"',
    'id="count-task_ref_200"',
    'id="bar-task_ref_50"',
    'id="bar-task_ref_100"',
    'id="bar-task_ref_200"',
    '50 Verified Direct Referrals',
    '100 Verified Direct Referrals',
    'Refer 200 Friends',
    '+0.50 USDT',
    '+1.00 USDT',
    '+2.00 USDT',
    'BUILTIN_REFERRAL_MILESTONES',
    'html[data-theme="day"] .task-milestone-track'
  ]) {
    assert.ok(html.includes(token), `index.html missing expected milestone UI token: ${token}`);
  }
  assert.equal(REFERRAL_MILESTONE_TASKS.length, 3);
});
