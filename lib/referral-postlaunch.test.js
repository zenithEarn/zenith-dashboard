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
  buildReferralTreeForUser,
  buildReferralDashboardPayload,
  buildReferralMembersPagePayload,
  DEFAULT_REFERRAL_RATES
} from './referrals.js';
import {
  DAILY_GIFT_PACK_LIMIT,
  getGiftPackStatus,
  openUserGiftPack,
  claimUserGiftPackReward
} from './gifts.js';
import {
  assessReferralRisk,
  createEmptySecurityStore,
  linkAccountToSecurityBuckets,
  computeHmacHexNode
} from './security.js';

const TEST_BOT_TOKEN = '123456789:POSTLAUNCH_TEST_BOT_TOKEN_NOT_REAL';
const TEST_ADMIN_SECRET = 'postlaunch_admin_secret_test_only_12345';
const DEFAULT_TASKS_CONFIG = [
  {
    id: 'task_channel',
    title: 'Join Our Telegram Channel',
    url: 'https://t.me/ZenivoraUpdate',
    verificationType: 'telegram_channel',
    chatTarget: '@ZenivoraUpdate',
    enabled: true
  },
  {
    id: 'task_group',
    title: 'Join Our Telegram Group',
    url: 'https://t.me/ZenivoraCommunity',
    verificationType: 'telegram_group',
    chatTarget: '@ZenivoraCommunity',
    enabled: true
  }
];

function makeMockKV(initial = {}) {
  const store = new Map(Object.entries(initial).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
  const puts = [];
  const gets = [];
  return {
    store,
    puts,
    gets,
    async get(key, type) {
      gets.push(key);
      const val = store.get(key);
      if (val === undefined) return null;
      return type === 'json' ? JSON.parse(val) : val;
    },
    async put(key, val) {
      puts.push(key);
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

function makeEnv(kv) {
  const doNs = createDurableObjectNamespace(ReferralGiftCoordinator);
  const env = {
    ZENIVORA_KV: kv,
    REFERRAL_GIFT_DO: doNs,
    TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN,
    ADMIN_SECRET: TEST_ADMIN_SECRET,
    ADMIN_TELEGRAM_IDS: '9990001'
  };
  doNs.bindEnv(env);
  return env;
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
    referralData: { referredBy: null, referrals: [], mandatoryTasks: {} },
    tasks: {
      task_channel: { verified: false, claimed: false },
      task_group: { verified: false, claimed: false }
    },
    security: {},
    deposits: [],
    withdrawals: [],
    claimedTasks: [],
    rewardHistory: [],
    welcomePackGranted: true,
    giftPacksAvailable: 0,
    giftPackStats: { welcomePackGranted: true, welcomePackGrantId: `WELCOME_${id}`, totalAwarded: 0, totalOpened: 0, totalRewards: 0, awardedReferralIds: [] },
    ...overrides
  };
}

async function callWorker(env, method, pathName, { headers = {}, body = null } = {}) {
  const req = new Request(`https://zenivora.example${pathName}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...headers
    },
    body: body ? JSON.stringify(body) : undefined
  });
  const res = await worker.fetch(req, env, { waitUntil() {} });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

function tgHeaders(userId, extra = {}) {
  return {
    'X-Telegram-Init-Data': signInitData({ id: Number(userId), first_name: `User ${userId}`, username: `u_${userId}` }),
    'X-Zenivora-User-Id': String(userId),
    ...extra
  };
}

async function withMockFetch(handler, fn) {
  const prev = globalThis.fetch;
  globalThis.fetch = handler;
  try {
    return await fn();
  } finally {
    globalThis.fetch = prev;
  }
}

function membershipFetch(rulesByUser = {}) {
  return async (url) => {
    const u = new URL(String(url));
    const chatId = u.searchParams.get('chat_id') || '';
    const userId = u.searchParams.get('user_id') || '';
    const rule = rulesByUser[userId] || { channel: 'member', group: 'member' };
    const isChannel = chatId.toLowerCase().includes('zenivoraupdate');
    const st = isChannel ? rule.channel : rule.group;
    if (st === 'TIMEOUT') {
      const err = new Error('Timed out');
      err.name = 'AbortError';
      throw err;
    }
    if (st === 'HTTP_500') {
      return { ok: false, status: 500, json: async () => ({ ok: false, error_code: 500, description: 'Internal error' }) };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, result: { status: st, user: { id: Number(userId), is_bot: false } } })
    };
  };
}

test('Post-Launch 1, 2, 3: Both joined verifies; channel-only or group-only stays Not Verified', async () => {
  const kv = makeMockKV({
    'zenivora:tasks': DEFAULT_TASKS_CONFIG,
    'zenivora:users:index': ['1001', '1002', '1003', '1004'],
    'zenivora:user:1001': makeUser('1001'),
    'zenivora:user:1002': makeUser('1002', { referralData: { referredBy: '1001', verified: false, status: 'pending', mandatoryTasks: {}, referrals: [] } }),
    'zenivora:user:1003': makeUser('1003', { referralData: { referredBy: '1001', verified: false, status: 'pending', mandatoryTasks: {}, referrals: [] } }),
    'zenivora:user:1004': makeUser('1004', { referralData: { referredBy: '1001', verified: false, status: 'pending', mandatoryTasks: {}, referrals: [] } })
  });
  const env = makeEnv(kv);
  await withMockFetch(membershipFetch({
    '1002': { channel: 'member', group: 'member' },
    '1003': { channel: 'member', group: 'left' },
    '1004': { channel: 'left', group: 'member' }
  }), async () => {
    const both = await callWorker(env, 'POST', '/api/referrals/verify-membership', { headers: tgHeaders('1002'), body: { userId: '1002' } });
    assert.equal(both.status, 200);
    assert.equal(both.json.verified, true);
    assert.equal(both.json.packsAwarded, 1);

    const chOnly = await callWorker(env, 'POST', '/api/referrals/verify-membership', { headers: tgHeaders('1003'), body: { userId: '1003' } });
    assert.equal(chOnly.status, 403);
    assert.equal(chOnly.json.verified, false);
    assert.equal(chOnly.json.error, 'MEMBERSHIP_INCOMPLETE');

    const grOnly = await callWorker(env, 'POST', '/api/referrals/verify-membership', { headers: tgHeaders('1004'), body: { userId: '1004' } });
    assert.equal(grOnly.status, 403);
    assert.equal(grOnly.json.verified, false);
    assert.equal(grOnly.json.error, 'MEMBERSHIP_INCOMPLETE');
  });

  const referrer = JSON.parse(kv.store.get('zenivora:user:1001'));
  assert.equal(referrer.giftPacksAvailable, 1);
  assert.equal(referrer.totalReferrals, 1);
});

test('Post-Launch 4: Telegram API timeout fails closed without verifying & retries transient errors', async () => {
  const kv = makeMockKV({
    'zenivora:tasks': DEFAULT_TASKS_CONFIG,
    'zenivora:users:index': ['1101', '1102'],
    'zenivora:user:1101': makeUser('1101'),
    'zenivora:user:1102': makeUser('1102', { referralData: { referredBy: '1101', verified: false, status: 'pending', mandatoryTasks: {}, referrals: [] } })
  });
  const env = makeEnv(kv);

  let timeoutAttempts = 0;
  await withMockFetch(async () => {
    timeoutAttempts += 1;
    const err = new Error('Timeout');
    err.name = 'AbortError';
    throw err;
  }, async () => {
    const res = await callWorker(env, 'GET', '/api/referrals/verification-status?userId=1102', { headers: tgHeaders('1102') });
    assert.equal(res.json.ok, false);
    assert.equal(res.json.verified, false);
    assert.equal(res.json.liveChecked, false);
    assert.equal(res.json.error, 'TIMEOUT');
  });
  assert.ok(timeoutAttempts >= 2, 'Expected retry attempts on transient timeout');

  // Verify user remains unverified
  const u = JSON.parse(kv.store.get('zenivora:user:1102'));
  assert.equal(u.referralData.verified, false);
});

test('Post-Launch 5 & 6: Multiple distinct Telegram accounts on same IP and same device auto-verify without manual approval', async () => {
  const now = Date.now();
  const store = createEmptySecurityStore();
  const sharedIp = computeHmacHexNode('203.0.113.55', store.salt);
  const sharedDev = computeHmacHexNode('zd_shared_phone_multi', store.salt);
  for (let i = 1; i <= 5; i++) {
    linkAccountToSecurityBuckets(store, { userId: `200${i}`, ipHash: sharedIp, deviceHash: sharedDev, nowMs: now });
  }
  const pureRisk = assessReferralRisk({
    store,
    userState: makeUser('2005'),
    ipHash: sharedIp,
    deviceHash: sharedDev,
    botConfigured: true,
    tgVerified: true,
    requireCaptchaForLowRisk: false,
    allowMultiAccount: true,
    nowMs: now
  });
  assert.equal(pureRisk.riskLevel, 'LOW');
  assert.equal(pureRisk.blockedByRisk, false);
  assert.equal(pureRisk.requiresAdditionalCaptcha, false);

  // Full Worker integration: 4 accounts from same IP AND same deviceId all verify automatically!
  const seed = {
    'zenivora:tasks': DEFAULT_TASKS_CONFIG,
    'zenivora:users:index': ['2100', '2101', '2102', '2103', '2104'],
    'zenivora:user:2100': makeUser('2100')
  };
  for (let i = 1; i <= 4; i++) {
    seed[`zenivora:user:210${i}`] = makeUser(`210${i}`, {
      referralData: { referredBy: '2100', verified: false, status: 'pending', mandatoryTasks: {}, referrals: [] }
    });
  }
  const kv = makeMockKV(seed);
  const env = makeEnv(kv);

  await withMockFetch(membershipFetch(), async () => {
    for (let i = 1; i <= 4; i++) {
      const uid = `210${i}`;
      const res = await callWorker(env, 'POST', '/api/referrals/verify-membership', {
        headers: tgHeaders(uid, { 'CF-Connecting-IP': '198.51.100.88' }),
        body: { userId: uid, deviceId: 'zd_same_family_device_01' }
      });
      assert.equal(res.status, 200, `Account ${uid} should auto-verify`);
      assert.equal(res.json.verified, true);
      assert.equal(res.json.packsAwarded, 1);
    }
  });
  const referrer = JSON.parse(kv.store.get('zenivora:user:2100'));
  assert.equal(referrer.giftPacksAvailable, 4);
  assert.equal(referrer.totalReferrals, 4);
});

test('Post-Launch 7, 9, 10: Duplicate verification requests & already-verified referrals never double-award Gift Packs', async () => {
  const kv = makeMockKV({
    'zenivora:tasks': DEFAULT_TASKS_CONFIG,
    'zenivora:users:index': ['3001', '3002'],
    'zenivora:user:3001': makeUser('3001'),
    'zenivora:user:3002': makeUser('3002', {
      referralData: { referredBy: '3001', verified: false, status: 'pending', mandatoryTasks: {}, referrals: [] }
    })
  });
  const env = makeEnv(kv);

  await withMockFetch(membershipFetch(), async () => {
    const first = await callWorker(env, 'POST', '/api/referrals/verify-membership', { headers: tgHeaders('3002'), body: { userId: '3002' } });
    assert.equal(first.status, 200);
    assert.equal(first.json.verified, true);
    assert.equal(first.json.packsAwarded, 1);

    const second = await callWorker(env, 'POST', '/api/referrals/verify-membership', { headers: tgHeaders('3002'), body: { userId: '3002' } });
    assert.equal(second.status, 200);
    assert.equal(second.json.verified, true);
    assert.equal(second.json.packsAwarded, 0);

    const third = await callWorker(env, 'POST', '/api/referrals/verify-membership', { headers: tgHeaders('3002'), body: { userId: '3002' } });
    assert.equal(third.json.packsAwarded, 0);
  });

  const referrer = JSON.parse(kv.store.get('zenivora:user:3001'));
  assert.equal(referrer.giftPacksAvailable, 1);
  assert.equal(referrer.giftPackStats.totalAwarded, 1);
});

test('Post-Launch 8: Batched pending referral backfill (dryRun -> live -> idempotent re-run)', async () => {
  const kv = makeMockKV({
    'zenivora:tasks': DEFAULT_TASKS_CONFIG,
    'zenivora:users:index': ['4001', '4002', '4003', '4004', '4005', '4006'],
    'zenivora:user:4001': makeUser('4001', {
      giftPacksAvailable: 1,
      giftPackStats: { welcomePackGranted: true, totalAwarded: 1, totalOpened: 0, totalRewards: 0, awardedReferralIds: ['4002'] }
    }),
    // Already verified
    'zenivora:user:4002': makeUser('4002', {
      referralData: { referredBy: '4001', verified: true, status: 'verified', packAwarded: true, verifiedAt: Date.now() - 10000, mandatoryTasks: { channel: { joined: true, verified: true, status: 'verified', telegramStatus: 'member' }, group: { joined: true, verified: true, status: 'verified', telegramStatus: 'member' } }, referrals: [] }
    }),
    // Pending, joined BOTH, unrewarded -> should verify & award 1 pack
    'zenivora:user:4003': makeUser('4003', {
      referralData: { referredBy: '4001', verified: false, status: 'pending', referrals: [] }
    }),
    // Previously flagged_high_risk ONLY from shared device, joined BOTH -> should reconcile & award 1 pack
    'zenivora:user:4004': makeUser('4004', {
      security: { riskLevel: 'HIGH', riskSignals: ['duplicate_device_high'] },
      referralData: { referredBy: '4001', verified: false, status: 'flagged_high_risk', blockedByRisk: true, referrals: [] }
    }),
    // Pending, only channel joined -> remain unverified
    'zenivora:user:4005': makeUser('4005', {
      referralData: { referredBy: '4001', verified: false, status: 'pending', referrals: [] }
    }),
    // Pending, Telegram API timeout -> skipped safely
    'zenivora:user:4006': makeUser('4006', {
      referralData: { referredBy: '4001', verified: false, status: 'pending', referrals: [] }
    })
  });
  const env = makeEnv(kv);

  await withMockFetch(membershipFetch({
    '4003': { channel: 'member', group: 'member' },
    '4004': { channel: 'member', group: 'member' },
    '4005': { channel: 'member', group: 'left' },
    '4006': { channel: 'TIMEOUT', group: 'member' }
  }), async () => {
    // 1. Dry run must make zero state changes
    const dry = await callWorker(env, 'POST', '/api/admin/referrals/reconcile', {
      headers: { 'X-Admin-Secret': TEST_ADMIN_SECRET },
      body: { dryRun: true, cursor: 0, batchSize: 25 }
    });
    assert.equal(dry.status, 200);
    assert.equal(dry.json.dryRun, true);
    assert.equal(dry.json.stats.wouldVerify, 2);
    assert.equal(dry.json.stats.packsWouldAward, 2);
    assert.equal(dry.json.stats.unverified, 1);
    assert.equal(dry.json.stats.skippedApiError, 1);
    assert.equal(dry.json.stats.skippedAlreadyVerified, 1);
    assert.equal(JSON.parse(kv.store.get('zenivora:user:4003')).referralData.verified, false);

    // 2. Live reconcile updates 4003 & 4004 only
    const live = await callWorker(env, 'POST', '/api/admin/referrals/reconcile', {
      headers: { 'X-Admin-Secret': TEST_ADMIN_SECRET },
      body: { dryRun: false, cursor: 0, batchSize: 25 }
    });
    assert.equal(live.status, 200);
    assert.equal(live.json.stats.verified, 2);
    assert.equal(live.json.stats.packsAwarded, 2);
    assert.equal(JSON.parse(kv.store.get('zenivora:user:4003')).referralData.verified, true);
    assert.equal(JSON.parse(kv.store.get('zenivora:user:4004')).referralData.verified, true);
    assert.equal(JSON.parse(kv.store.get('zenivora:user:4005')).referralData.verified, false);
    assert.equal(JSON.parse(kv.store.get('zenivora:user:4006')).referralData.verified, false);

    // 3. Re-running live reconcile is 100% idempotent (0 extra packs)
    const rerun = await callWorker(env, 'POST', '/api/admin/referrals/reconcile', {
      headers: { 'X-Admin-Secret': TEST_ADMIN_SECRET },
      body: { dryRun: false, cursor: 0, batchSize: 25 }
    });
    assert.equal(rerun.status, 200);
    assert.equal(rerun.json.stats.verified, 0);
    assert.equal(rerun.json.stats.packsAwarded, 0);
  });

  const referrer = JSON.parse(kv.store.get('zenivora:user:4001'));
  assert.equal(referrer.giftPacksAvailable, 3);
  assert.equal(referrer.totalReferrals, 3);
});

test('Post-Launch 11: Gift Pack daily opening limit remains strictly 5 per UTC day', () => {
  const now = Date.UTC(2026, 11, 23, 10, 0, 0);
  const user = makeUser('5001', { giftPacksAvailable: 12 });
  assert.equal(DAILY_GIFT_PACK_LIMIT, 5);

  for (let i = 0; i < 5; i++) {
    const res = openUserGiftPack(user, { now: now + i * 2000, rngFn: () => 50 });
    assert.equal(res.ok, true, `Opening ${i + 1} should succeed`);
    if (res.pendingReward && Number(res.pendingReward.reward) > 0) {
      const claimed = claimUserGiftPackReward(user, { now: now + i * 2000 + 500 });
      assert.equal(claimed.ok, true, `Claiming ${i + 1} should succeed`);
    }
  }
  const sixth = openUserGiftPack(user, { now: now + 12000, rngFn: () => 50 });
  assert.equal(sixth.ok, false);
  assert.equal(sixth.error, 'DAILY_LIMIT_REACHED');
  const st = getGiftPackStatus(user, now + 12000);
  assert.equal(st.dailyLimit, 5);
  assert.equal(st.openedToday, 5);
  assert.equal(st.availablePacks, 7);
});

test('Post-Launch 12, 13, 14: L1-L5 tree traversal includes descendants through unverified intermediates and stops circular loops', () => {
  const now = Date.now();
  // Chain: 6001 -> 6002(UNVERIFIED L1) -> 6003(VERIFIED L2) -> 6004(UNVERIFIED L3) -> 6005(VERIFIED L4) -> 6006(VERIFIED L5)
  // Also circular attempt: 6006 -> 6001 (must not loop)
  const users = [
    makeUser('6001', { referralData: { referredBy: '6006', verified: true, referrals: [{ userId: '6002', verified: false }] } }),
    makeUser('6002', { referralData: { referredBy: '6001', verified: false, status: 'pending', referredAt: now - 50000 } }),
    makeUser('6003', { referralData: { referredBy: '6002', verified: true, status: 'verified', verifiedAt: now - 40000, mandatoryTasks: { channel: { joined: true, verified: true, status: 'verified', telegramStatus: 'member' }, group: { joined: true, verified: true, status: 'verified', telegramStatus: 'member' } } } }),
    makeUser('6004', { referralData: { referredBy: '6003', verified: false, status: 'pending', referredAt: now - 30000 } }),
    makeUser('6005', { referralData: { referredBy: '6004', verified: true, status: 'verified', verifiedAt: now - 20000, mandatoryTasks: { channel: { joined: true, verified: true, status: 'verified', telegramStatus: 'member' }, group: { joined: true, verified: true, status: 'verified', telegramStatus: 'member' } } } }),
    makeUser('6006', { referralData: { referredBy: '6005', verified: true, status: 'verified', verifiedAt: now - 10000, mandatoryTasks: { channel: { joined: true, verified: true, status: 'verified', telegramStatus: 'member' }, group: { joined: true, verified: true, status: 'verified', telegramStatus: 'member' } } } })
  ];

  const tree = buildReferralTreeForUser('6001', users);
  assert.equal(tree.allLevels[1].length, 1);
  assert.equal(tree.levels[1].length, 0); // L1 unverified -> NOT counted as verified
  assert.equal(tree.allLevels[2].length, 1);
  assert.equal(tree.levels[2].length, 1); // L2 verified STILL FOUND despite unverified L1!
  assert.equal(tree.allLevels[3].length, 1);
  assert.equal(tree.levels[3].length, 0); // L3 unverified -> visible in allLevels, uncounted in verified
  assert.equal(tree.allLevels[4].length, 1);
  assert.equal(tree.levels[4].length, 1);
  assert.equal(tree.allLevels[5].length, 1);
  assert.equal(tree.levels[5].length, 1);
  assert.equal(tree.totalVerifiedReferrals, 3); // 6003, 6005, 6006 ONLY
  assert.equal(tree.totalHistoryReferrals, 5);

  const l3WithPending = buildReferralMembersPagePayload('6001', users, { level: 3, includePending: true });
  assert.equal(l3WithPending.total, 1);
  assert.equal(l3WithPending.members[0].verified, false);
  const l5WithPending = buildReferralMembersPagePayload('6001', users, { level: 5, includePending: true });
  assert.equal(l5WithPending.total, 1);
  assert.equal(l5WithPending.members[0].verified, true);
  const dash = buildReferralDashboardPayload(users[0], users, { referralRates: DEFAULT_REFERRAL_RATES });
  assert.equal(dash.levels[4].verifiedMembers, 1);
  assert.equal(dash.levels[4].totalHistoryMembers, 1);
  assert.equal(dash.levels[2].totalHistoryMembers, 1);
  assert.equal(dash.levels[2].verifiedMembers, 0);
});

test('Post-Launch 15: Large referral history pagination works accurately across pages without duplicates', () => {
  const root = makeUser('7001');
  const users = [root];
  for (let i = 1; i <= 35; i++) {
    users.push(makeUser(String(7100 + i), {
      username: `member_${i}`,
      referralData: {
        referredBy: '7001',
        verified: i % 2 === 0,
        status: i % 2 === 0 ? 'verified' : 'pending',
        referredAt: Date.now() - i * 1000,
        verifiedAt: i % 2 === 0 ? Date.now() - i * 500 : null
      }
    }));
  }
  const p1 = buildReferralMembersPagePayload('7001', users, { level: 1, page: 1, limit: 10, includePending: true });
  const p2 = buildReferralMembersPagePayload('7001', users, { level: 1, page: 2, limit: 10, includePending: true });
  const p3 = buildReferralMembersPagePayload('7001', users, { level: 1, page: 3, limit: 10, includePending: true });
  const p4 = buildReferralMembersPagePayload('7001', users, { level: 1, page: 4, limit: 10, includePending: true });
  assert.equal(p1.total, 35);
  assert.equal(p1.totalPages, 4);
  assert.equal(p1.hasMore, true);
  assert.equal(p4.hasMore, false);
  assert.equal(p4.members.length, 5);
  const allNames = [...p1.members, ...p2.members, ...p3.members, ...p4.members].map(m => m.username);
  assert.equal(new Set(allNames).size, 35);
});

test('Post-Launch 16 & 17: Express server.js parity + GET verification-status skips redundant writes', async () => {
  // Worker skips redundant KV writes on unchanged GET verification-status
  const kv = makeMockKV({
    'zenivora:tasks': DEFAULT_TASKS_CONFIG,
    'zenivora:users:index': ['8001'],
    'zenivora:user:8001': makeUser('8001', {
      username: 'u_8001',
      firstName: 'User 8001',
      security: { boundTelegramUserId: '8001' },
      giftPackStats: {
        welcomePackGranted: true,
        welcomePackGrantId: 'WELCOME_8001',
        totalAwarded: 0,
        totalOpened: 0,
        totalRewards: 0,
        awardedReferralIds: []
      },
      referralData: {
        referredBy: null,
        referrals: [],
        mandatoryTasks: {
          channel: { status: 'verified', joined: true, verified: true, telegramStatus: 'member', checkedAt: Date.now() - 5000 },
          group: { status: 'verified', joined: true, verified: true, telegramStatus: 'member', checkedAt: Date.now() - 5000 }
        }
      }
    })
  });
  const env = makeEnv(kv);
  await withMockFetch(membershipFetch(), async () => {
    const first = await callWorker(env, 'GET', '/api/referrals/verification-status?userId=8001', { headers: tgHeaders('8001') });
    assert.equal(first.status, 200);
    const putsAfterFirst = kv.puts.filter(k => k === 'zenivora:user:8001').length;

    const second = await callWorker(env, 'GET', '/api/referrals/verification-status?userId=8001', { headers: tgHeaders('8001') });
    assert.equal(second.status, 200);
    assert.equal(second.json.referralVerification.liveChecked, true);
    assert.equal(second.json.referralVerification.channel.verified, true);
    assert.equal(second.json.referralVerification.group.verified, true);
    const putsAfterSecond = kv.puts.filter(k => k === 'zenivora:user:8001').length;
    assert.equal(putsAfterSecond, putsAfterFirst, 'Repeated unchanged GET status must skip redundant KV write');
  });

  // Express server.js parity check for L1-L5 dashboard & reconcile endpoint auth
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zenivora-pl-'));
  const dbPath = path.join(tmpDir, 'db.json');
  const port = 40100 + Math.floor(Math.random() * 1000);
  fs.writeFileSync(dbPath, JSON.stringify({
    'zenivora:users:index': ['9001', '9002', '9003'],
    'zenivora:user:9001': makeUser('9001'),
    'zenivora:user:9002': makeUser('9002', { referralData: { referredBy: '9001', verified: false, status: 'pending' } }),
    'zenivora:user:9003': makeUser('9003', { referralData: { referredBy: '9002', verified: true, status: 'verified', verifiedAt: Date.now() - 1000 } })
  }));

  const proc = spawn(process.execPath, ['server.js'], {
    cwd: process.cwd(),
    env: { ...process.env, PORT: String(port), ZENIVORA_DB_FILE: dbPath, TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN, ADMIN_SECRET: TEST_ADMIN_SECRET },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  try {
    const base = `http://127.0.0.1:${port}`;
    let ready = false;
    for (let i = 0; i < 40; i++) {
      try {
        const r = await fetch(`${base}/api/app/config`);
        if (r.ok) { ready = true; break; }
      } catch (_) {}
      await new Promise(r => setTimeout(r, 150));
    }
    assert.equal(ready, true, 'Express server should boot cleanly');

    const l2 = await fetch(`${base}/api/referrals/members?userId=9001&level=2&page=1&limit=10&includePending=1`, { headers: tgHeaders('9001') });
    const l2Json = await l2.json();
    assert.equal(l2.status, 200);
    assert.equal(l2Json.total, 1, 'Express must also return L2 descendant beneath unverified L1');

    const unauthRec = await fetch(`${base}/api/admin/referrals/reconcile`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(unauthRec.status, 401);
  } finally {
    proc.kill('SIGTERM');
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
