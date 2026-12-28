import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import worker, { ReferralGiftCoordinator } from '../worker.js';
import { createDurableObjectNamespace } from './test-do-helper.js';
import {
  evaluateTelegramChatMemberResponse,
  buildReferralGraph,
  buildReferralTreeForUser,
  buildReferralDashboardPayload,
  buildReferralMembersPagePayload,
  countStrictVerifiedDirectReferrals,
  buildReferralMilestoneStatus,
  getWithdrawalEligibility,
  FREE_LIFETIME_WITHDRAWAL_LIMIT
} from './referrals.js';

const TEST_BOT_TOKEN = '123456789:TEST_BOT_TOKEN_VERIFY_FIXES';
const TEST_ADMIN_SECRET = 'test_admin_secret_verify_fixes';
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

function makeEnv(kv, overrides = {}) {
  const doNs = createDurableObjectNamespace(ReferralGiftCoordinator);
  const env = {
    ZENIVORA_KV: kv,
    REFERRAL_GIFT_DO: doNs,
    TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN,
    ADMIN_SECRET: TEST_ADMIN_SECRET,
    ADMIN_TELEGRAM_ID: ADMIN_ID,
    ...overrides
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
  const base = {
    userId: String(id),
    username: `user_${id}`,
    firstName: `User ${id}`,
    status: 'active',
    balance: 0,
    lockedBalance: 0,
    totalEarned: 0,
    referralEarnings: 0,
    totalReferrals: 0,
    createdAt: Date.now() - 120000,
    welcomePackGranted: true,
    referralData: {
      referredBy: null,
      referrals: [],
      verified: false,
      status: 'none',
      commissionEligible: false,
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
    }
  };
  return {
    ...base,
    ...overrides,
    referralData: {
      ...base.referralData,
      ...(overrides.referralData || {}),
      mandatoryTasks: {
        ...base.referralData.mandatoryTasks,
        ...(overrides.referralData?.mandatoryTasks || {})
      }
    },
    tasks: {
      ...base.tasks,
      ...(overrides.tasks || {})
    },
    security: {
      ...base.security,
      ...(overrides.security || {})
    },
    giftPackStats: {
      ...base.giftPackStats,
      ...(overrides.giftPackStats || {})
    }
  };
}

function makeJoinedMandatoryTasks(ts = Date.now() - 5000, verified = true) {
  return {
    channel: {
      status: verified ? 'verified' : 'joined',
      joined: true,
      verified,
      telegramStatus: 'member',
      checkedAt: ts
    },
    group: {
      status: verified ? 'verified' : 'joined',
      joined: true,
      verified,
      telegramStatus: 'member',
      checkedAt: ts
    }
  };
}

async function withMockFetch(handler, fn) {
  const prevFetch = globalThis.fetch;
  globalThis.fetch = handler;
  try {
    return await fn();
  } finally {
    globalThis.fetch = prevFetch;
  }
}

async function workerFetch(env, path, { method = 'GET', userId, body, headers = {} } = {}) {
  const initData = userId ? signInitData({ id: Number(userId), first_name: `User ${userId}`, username: `user_${userId}` }) : null;
  const reqHeaders = {
    'Content-Type': 'application/json',
    ...(initData ? { 'X-Telegram-Init-Data': initData } : {}),
    ...headers
  };
  const req = new Request(`https://zenivora.test${path}`, {
    method,
    headers: reqHeaders,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  });
  return worker.fetch(req, env, { waitUntil: () => {} });
}

test('1 & 5: Verified referral stays verified across 429, 5xx, timeout, and network errors', async () => {
  const cases = [
    { name: 'HTTP 429', impl: async () => new Response(JSON.stringify({ ok: false, error_code: 429, description: 'Too Many Requests' }), { status: 429 }) },
    { name: 'HTTP 503', impl: async () => new Response(JSON.stringify({ ok: false, error_code: 503, description: 'Service Unavailable' }), { status: 503 }) },
    { name: 'HTTP 500 invalid JSON', impl: async () => new Response('<html>500</html>', { status: 500 }) },
    { name: 'AbortError timeout', impl: async () => { const e = new Error('timed out'); e.name = 'AbortError'; throw e; } },
    { name: 'Network failure', impl: async () => { throw new TypeError('fetch failed'); } }
  ];

  for (const tc of cases) {
    const kv = createSharedKV({
      'zenivora:tasks:config': DEFAULT_TASKS,
      'zenivora:users:index': ['1001', '1002'],
      'zenivora:user:1001': makeUser('1001'),
      'zenivora:user:1002': makeUser('1002', {
        referralData: {
          referredBy: '1001',
          referredAt: Date.now() - 86400000,
          verified: true,
          verifiedAt: Date.now() - 80000000,
          status: 'verified',
          commissionEligible: true,
          membershipRevokedAt: null,
          mandatoryTasks: makeJoinedMandatoryTasks()
        }
      })
    });
    const env = makeEnv(kv);

    await withMockFetch(tc.impl, async () => {
      const res = await workerFetch(env, '/api/referrals/verification-status', { userId: '1002' });
      assert.ok(res.status >= 500 || res.status === 429, `${tc.name}: expected error status, got ${res.status}`);
      const stored = JSON.parse(await kv.get('zenivora:user:1002'));
      assert.equal(stored.referralData.verified, true, `${tc.name}: verified must remain true`);
      assert.equal(stored.referralData.status, 'verified', `${tc.name}: status must remain verified`);
      assert.equal(stored.referralData.commissionEligible, true, `${tc.name}: commissionEligible must remain true`);
      assert.equal(stored.referralData.membershipRevokedAt, null, `${tc.name}: membershipRevokedAt must stay null`);
    });
  }
});

test('2: Previously verified reverification_required referral recovers on authoritative rejoin (and stays held if admin/risk held)', async () => {
  const verifiedAt = Date.now() - 86400000;
  const revokedAt = Date.now() - 3600000;
  const kv = createSharedKV({
    'zenivora:tasks:config': DEFAULT_TASKS,
    'zenivora:users:index': ['2001', '2002', '2003'],
    'zenivora:user:2001': makeUser('2001'),
    'zenivora:user:2002': makeUser('2002', {
      referralData: {
        referredBy: '2001',
        referredAt: verifiedAt - 1000,
        verified: true,
        verifiedAt,
        status: 'reverification_required',
        commissionEligible: false,
        membershipRevokedAt: revokedAt,
        mandatoryTasks: {
          channel: { status: 'not_joined', joined: false, verified: false, telegramStatus: 'left', checkedAt: revokedAt },
          group: { status: 'joined', joined: true, verified: false, telegramStatus: 'member', checkedAt: revokedAt }
        }
      }
    }),
    'zenivora:user:2003': makeUser('2003', {
      referralData: {
        referredBy: '2001',
        referredAt: verifiedAt - 1000,
        verified: true,
        verifiedAt,
        status: 'rejected_risk',
        commissionEligible: false,
        commissionRevokedByAdmin: true,
        membershipRevokedAt: revokedAt,
        mandatoryTasks: {
          channel: { status: 'not_joined', joined: false, verified: false, telegramStatus: 'left', checkedAt: revokedAt },
          group: { status: 'not_joined', joined: false, verified: false, telegramStatus: 'left', checkedAt: revokedAt }
        }
      }
    })
  });
  const env = makeEnv(kv);

  await withMockFetch(async () => new Response(JSON.stringify({
    ok: true,
    result: { status: 'member', user: { is_bot: false } }
  }), { status: 200, headers: { 'Content-Type': 'application/json' } }), async () => {
    const res = await workerFetch(env, '/api/referrals/verification-status', { userId: '2002' });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.referralVerification.verified, true);
    assert.equal(data.referralVerification.statusLabel, 'Verified');

    const recovered = JSON.parse(await kv.get('zenivora:user:2002'));
    assert.equal(recovered.referralData.verified, true);
    assert.equal(recovered.referralData.status, 'verified');
    assert.equal(recovered.referralData.commissionEligible, true);
    assert.equal(recovered.referralData.membershipRevokedAt, null);

    // Admin/risk held referral must NOT auto-recover even when both communities are joined.
    const heldRes = await workerFetch(env, '/api/referrals/verification-status', { userId: '2003' });
    assert.equal(heldRes.status, 200);
    const stillHeld = JSON.parse(await kv.get('zenivora:user:2003'));
    assert.equal(stillHeld.referralData.status, 'rejected_risk');
    assert.equal(stillHeld.referralData.commissionEligible, false);
  });
});

test('3: Verified referral hitting MEDIUM / soft risk signals is NOT downgraded by POST /api/referrals/verify-membership', async () => {
  const now = Date.now();
  const kv = createSharedKV({
    'zenivora:tasks:config': DEFAULT_TASKS,
    'zenivora:users:index': ['3001', '3002'],
    'zenivora:user:3001': makeUser('3001', {
      giftPacksAvailable: 1,
      giftPackStats: {
        welcomePackGranted: true,
        welcomePackGrantId: 'WELCOME_3001',
        totalAwarded: 1,
        totalOpened: 0,
        totalRewards: 0,
        awardedReferralIds: ['3002']
      }
    }),
    'zenivora:user:3002': makeUser('3002', {
      referralData: {
        referredBy: '3001',
        referredAt: now - 50000,
        verified: true,
        verifiedAt: now - 40000,
        status: 'verified',
        commissionEligible: true,
        packAwarded: true,
        mandatoryTasks: makeJoinedMandatoryTasks(now - 40000, true)
      },
      security: {
        failedCaptchaAttempts: 3, // triggers MEDIUM / soft risk challenge without Turnstile pass
        captchaVerified: false
      }
    })
  });
  const env = makeEnv(kv);

  await withMockFetch(async () => new Response(JSON.stringify({
    ok: true,
    result: { status: 'member', user: { is_bot: false } }
  }), { status: 200, headers: { 'Content-Type': 'application/json' } }), async () => {
    const res = await workerFetch(env, '/api/referrals/verify-membership', {
      method: 'POST',
      userId: '3002',
      body: {}
    });
    assert.equal(res.status, 200);
    const stored = JSON.parse(await kv.get('zenivora:user:3002'));
    assert.equal(stored.referralData.verified, true);
    assert.equal(stored.referralData.status, 'verified');
    assert.equal(stored.referralData.commissionEligible, true);
  });
});

test('4: Unknown, empty, and malformed Telegram membership statuses return retryable TELEGRAM_ERROR (never NOT_JOINED)', () => {
  const cases = [
    { data: { ok: true, result: {} }, ok: true, code: 200 },
    { data: { ok: true, result: { status: '' } }, ok: true, code: 200 },
    { data: { ok: true, result: { status: 'mystery_status' } }, ok: true, code: 200 },
    { data: { ok: true, result: null }, ok: true, code: 200 },
    { data: { ok: true, result: { status: 'restricted' } }, ok: true, code: 200 },
    { data: { ok: false, error_code: 429, description: 'Too Many Requests' }, ok: false, code: 429 },
    { data: { ok: false, error_code: 500, description: 'Internal error' }, ok: false, code: 500 },
    { data: null, ok: true, code: 200 }
  ];
  for (const tc of cases) {
    const res = evaluateTelegramChatMemberResponse(tc.data, tc.ok, tc.code);
    assert.equal(res.ok, false, `Expected ok=false for ${JSON.stringify(tc.data)}`);
    assert.equal(res.retryable, true, `Expected retryable=true for ${JSON.stringify(tc.data)}`);
    assert.notEqual(res.status, 'NOT_JOINED', `Must NEVER classify as NOT_JOINED for ${JSON.stringify(tc.data)}`);
  }

  // Authoritative non-member statuses still return NOT_JOINED.
  assert.equal(evaluateTelegramChatMemberResponse({ ok: true, result: { status: 'left' } }, true, 200).status, 'NOT_JOINED');
  assert.equal(evaluateTelegramChatMemberResponse({ ok: true, result: { status: 'kicked' } }, true, 200).status, 'NOT_JOINED');
  assert.equal(evaluateTelegramChatMemberResponse({ ok: true, result: { status: 'restricted', is_member: false } }, true, 200).status, 'NOT_JOINED');
  assert.equal(evaluateTelegramChatMemberResponse({ ok: false, error_code: 400, description: 'Bad Request: user not found' }, false, 400).status, 'NOT_JOINED');
  // Valid restricted member counts as joined.
  assert.equal(evaluateTelegramChatMemberResponse({ ok: true, result: { status: 'restricted', is_member: true } }, true, 200).joined, true);
});

test('6: POST /api/tasks/verify with stale state never wipes verified flags on API error and sets reverification_required on authoritative NOT_JOINED', async () => {
  const now = Date.now();
  const kv = createSharedKV({
    'zenivora:tasks:config': DEFAULT_TASKS,
    'zenivora:users:index': ['4001', '4002'],
    'zenivora:user:4001': makeUser('4001'),
    'zenivora:user:4002': makeUser('4002', {
      tasks: {
        task_channel: { verified: true, claimed: true },
        task_group: { verified: true, claimed: true }
      },
      claimedTasks: ['task_channel', 'task_group'],
      referralData: {
        referredBy: '4001',
        referredAt: now - 86400000,
        verified: true,
        verifiedAt: now - 80000000,
        status: 'verified',
        commissionEligible: true,
        mandatoryTasks: makeJoinedMandatoryTasks(now - 80000000, true)
      }
    })
  });
  const env = makeEnv(kv);

  // Temporary Telegram API error must preserve mandatoryTasks and referral verified status.
  await withMockFetch(async () => new Response(JSON.stringify({ ok: false, error_code: 429, description: 'Too Many Requests' }), { status: 429 }), async () => {
    const res = await workerFetch(env, '/api/tasks/verify', {
      method: 'POST',
      userId: '4002',
      body: { taskId: 'task_channel', forceRefresh: true }
    });
    assert.ok(res.status >= 429);
    const stored = JSON.parse(await kv.get('zenivora:user:4002'));
    assert.equal(stored.referralData.mandatoryTasks.channel.verified, true);
    assert.equal(stored.referralData.verified, true);
    assert.equal(stored.referralData.status, 'verified');
    assert.equal(stored.tasks.task_channel.claimed, true);
  });

  // Authoritative NOT_JOINED sets reverification_required consistently while keeping claimed task intact.
  await withMockFetch(async () => new Response(JSON.stringify({ ok: true, result: { status: 'left' } }), { status: 200 }), async () => {
    const res = await workerFetch(env, '/api/tasks/verify', {
      method: 'POST',
      userId: '4002',
      body: { taskId: 'task_channel' }
    });
    assert.equal(res.status, 403);
    const stored = JSON.parse(await kv.get('zenivora:user:4002'));
    assert.equal(stored.referralData.mandatoryTasks.channel.joined, false);
    assert.equal(stored.referralData.status, 'reverification_required');
    assert.equal(stored.referralData.commissionEligible, false);
    assert.ok(stored.referralData.membershipRevokedAt > 0);
    assert.equal(stored.tasks.task_channel.claimed, true);
  });
});

test('7 & 13: Scheduled cron deposit bonus and concurrent referral verification preserve ALL state (balance, history, bonus, verification)', async () => {
  const now = Date.now();
  let injected = false;
  let kv;
  const hook = async (key) => {
    // Wait until cron reads user 5002 and starts writing, then interleave a referral verification patch through DO.
    if (!injected && key === 'zenivora:user:5002') {
      injected = true;
    }
  };
  kv = createSharedKV({
    'zenivora:tasks:config': DEFAULT_TASKS,
    'zenivora:users:index': ['5001', '5002'],
    'zenivora:user:5001': makeUser('5001'),
    'zenivora:user:5002': makeUser('5002', {
      balance: 2.5,
      referralEarnings: 0.75,
      deposits: [{ id: 'DEP_1', userId: '5002', amount: 10, verifiedAmount: 10, credited: true, status: 'Locked (120h)', createdAt: now - 86400000, unlockAt: now + 86400000 * 10 }],
      rewardHistory: [{ id: 'RH_1', type: 'commission', amount: 0.75, createdAt: now - 40000 }],
      giftPacksAvailable: 0,
      referralData: {
        referredBy: '5001',
        referredAt: now - 86400000,
        verified: true,
        verifiedAt: now - 80000000,
        status: 'reverification_required',
        commissionEligible: false,
        membershipRevokedAt: now - 10000,
        mandatoryTasks: {
          channel: { status: 'not_joined', joined: false, verified: false, telegramStatus: 'left', checkedAt: now - 10000 },
          group: { status: 'joined', joined: true, verified: false, telegramStatus: 'member', checkedAt: now - 10000 }
        }
      }
    })
  }, { putHook: hook });
  const env = makeEnv(kv);

  await withMockFetch(async () => new Response(JSON.stringify({ ok: true, result: { status: 'member', user: { is_bot: false } } }), { status: 200 }), async () => {
    const bgTasks = [];
    const ctx = { waitUntil: (p) => bgTasks.push(p) };
    const cronPromise = worker.scheduled({ cron: '0 * * * *', scheduledTime: now }, env, ctx);
    const verifyPromise = workerFetch(env, '/api/referrals/verification-status', { userId: '5002' });
    await Promise.all([cronPromise, verifyPromise]);
    await Promise.all(bgTasks);

    const stored = JSON.parse(await kv.get('zenivora:user:5002'));
    assert.equal(stored.balance, 2.5, 'balance must not be lost');
    assert.equal(stored.referralEarnings, 0.75, 'referralEarnings must not be lost');
    assert.ok(stored.rewardHistory.some((r) => r.id === 'RH_1'), 'rewardHistory must be preserved');
    assert.equal(stored.referralData.status, 'verified', 'concurrent referral recovery must persist');
    assert.equal(stored.referralData.commissionEligible, true);
    assert.equal(stored.referralData.membershipRevokedAt, null);
    assert.ok(stored.giftPacksAvailable >= 1, 'daily deposit bonus gift pack must persist');
  });
});

test('8: Concurrent verify-membership Gift Pack award and verification-status check yield exact 1 pack and intact status', async () => {
  const now = Date.now();
  const kv = createSharedKV({
    'zenivora:tasks:config': DEFAULT_TASKS,
    'zenivora:users:index': ['6001', '6002'],
    'zenivora:user:6001': makeUser('6001', { giftPacksAvailable: 0 }),
    'zenivora:user:6002': makeUser('6002', {
      balance: 1.25,
      rewardHistory: [{ id: 'RH_KEEP', amount: 1.25, type: 'task', createdAt: now - 5000 }],
      referralData: {
        referredBy: '6001',
        referredAt: now - 60000,
        verified: false,
        status: 'pending',
        commissionEligible: false,
        mandatoryTasks: {}
      }
    })
  });
  const env = makeEnv(kv);

  await withMockFetch(async (url) => {
    if (String(url).includes('getChatMember')) {
      await new Promise((r) => setTimeout(r, 15));
      return new Response(JSON.stringify({ ok: true, result: { status: 'member', user: { is_bot: false } } }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
  }, async () => {
    const [r1, r2, r3] = await Promise.all([
      workerFetch(env, '/api/referrals/verify-membership', { method: 'POST', userId: '6002', body: {} }),
      workerFetch(env, '/api/referrals/verification-status', { userId: '6002' }),
      workerFetch(env, '/api/referrals/verify-membership', { method: 'POST', userId: '6002', body: {} })
    ]);
    assert.ok([200, 429].includes(r1.status));
    assert.equal(r2.status, 200);
    assert.ok([200, 429].includes(r3.status));

    const referrer = JSON.parse(await kv.get('zenivora:user:6001'));
    const referred = JSON.parse(await kv.get('zenivora:user:6002'));
    assert.equal(referrer.giftPacksAvailable, 1, 'exact 1 Gift Pack must be awarded');
    assert.deepEqual(referrer.giftPackStats.awardedReferralIds, ['6002']);
    assert.equal(referred.referralData.verified, true);
    assert.equal(referred.referralData.status, 'verified');
    assert.equal(referred.balance, 1.25);
    assert.ok(referred.rewardHistory.some((r) => r.id === 'RH_KEEP'));
  });
});

test('9 & 13: Concurrent /user/patch writes on the same referred user serialize cleanly without lost updates', async () => {
  const now = Date.now();
  const kv = createSharedKV({
    'zenivora:tasks:config': DEFAULT_TASKS,
    'zenivora:users:index': ['7001', '7002'],
    'zenivora:user:7001': makeUser('7001'),
    'zenivora:user:7002': makeUser('7002', {
      balance: 3,
      deposits: [{ id: 'DEP_MATURE', userId: '7002', amount: 10, verifiedAmount: 10, credited: true, status: 'Locked (120h)', createdAt: now - 86400000 * 31, unlockAt: now - 1000 }],
      rewardHistory: [{ id: 'RH_ORIG', amount: 3, type: 'deposit', createdAt: now - 86400000 * 31 }],
      referralData: {
        referredBy: '7001',
        referredAt: now - 100000,
        verified: true,
        verifiedAt: now - 90000,
        status: 'reverification_required',
        commissionEligible: false,
        membershipRevokedAt: now - 5000,
        mandatoryTasks: makeJoinedMandatoryTasks(now - 90000, true)
      }
    })
  });
  const env = makeEnv(kv);
  const userStub = env.REFERRAL_GIFT_DO.get(env.REFERRAL_GIFT_DO.idFromName('user:7002'));

  const callPatch = (payload) => userStub.fetch(new Request('https://do.local/user/patch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId: '7002', now, ...payload })
  }));

  const [p1, p2, p3, p4] = await Promise.all([
    callPatch({ op: 'referral_membership_check', membershipResult: { channel: { ok: true, joined: true, telegramStatus: 'member' }, group: { ok: true, joined: true, telegramStatus: 'member' } } }),
    callPatch({ op: 'daily_deposit_bonus' }),
    callPatch({ op: 'task_mandatory_update', mandatoryKind: 'channel', taskId: 'task_channel', joined: true, markTaskVerified: true, telegramStatus: 'member' }),
    callPatch({ op: 'profile_sync', username: 'synced_7002' })
  ]);
  for (const r of [p1, p2, p3, p4]) assert.equal(r.status, 200);

  const stored = JSON.parse(await kv.get('zenivora:user:7002'));
  assert.equal(stored.referralData.status, 'verified');
  assert.equal(stored.referralData.commissionEligible, true);
  assert.equal(stored.tasks.task_channel.verified, true);
  assert.ok(stored.giftPacksAvailable >= 1, 'daily deposit bonus preserved');
  assert.equal(stored.balance, 3);
  assert.ok(stored.rewardHistory.some((r) => r.id === 'RH_ORIG'));
});

test('10 & 11: L1-L5 tree keeps descendants visible through pending/re-verify ancestors, separates verified vs lifetime counts, and milestones count strictly verified L1 only', async () => {
  const now = Date.now();
  const root = makeUser('8000');
  const l1Pending = makeUser('8001', {
    referralData: { referredBy: '8000', referredAt: now - 50000, verified: false, status: 'pending', mandatoryTasks: {} }
  });
  const l1Reverify = makeUser('8002', {
    referralData: { referredBy: '8000', referredAt: now - 40000, verified: true, verifiedAt: now - 35000, status: 'reverification_required', commissionEligible: false, membershipRevokedAt: now - 1000, mandatoryTasks: makeJoinedMandatoryTasks(now - 35000, true) }
  });
  const l1Verified = makeUser('8003', {
    referralData: { referredBy: '8000', referredAt: now - 30000, verified: true, verifiedAt: now - 25000, status: 'verified', commissionEligible: true, mandatoryTasks: makeJoinedMandatoryTasks(now - 25000, true) }
  });
  // L2 under pending L1 — must remain visible!
  const l2 = makeUser('8004', {
    referralData: { referredBy: '8001', referredAt: now - 20000, verified: true, verifiedAt: now - 15000, status: 'verified', commissionEligible: true, mandatoryTasks: makeJoinedMandatoryTasks(now - 15000, true) }
  });
  const l3 = makeUser('8005', {
    referralData: { referredBy: '8004', referredAt: now - 10000, verified: true, verifiedAt: now - 9000, status: 'verified', commissionEligible: true, mandatoryTasks: makeJoinedMandatoryTasks(now - 9000, true) }
  });
  const l4 = makeUser('8006', {
    referralData: { referredBy: '8005', referredAt: now - 8000, verified: true, verifiedAt: now - 7000, status: 'verified', commissionEligible: true, mandatoryTasks: makeJoinedMandatoryTasks(now - 7000, true) }
  });
  const l5 = makeUser('8007', {
    referralData: { referredBy: '8006', referredAt: now - 6000, verified: true, verifiedAt: now - 5000, status: 'verified', commissionEligible: true, mandatoryTasks: makeJoinedMandatoryTasks(now - 5000, true) }
  });

  const allUsers = [root, l1Pending, l1Reverify, l1Verified, l2, l3, l4, l5];
  const graph = buildReferralGraph(allUsers);
  const tree = buildReferralTreeForUser('8000', graph);

  assert.equal(tree.allLevels[1].length, 3);
  assert.equal(tree.levels[1].length, 1);
  assert.equal(tree.allLevels[2].length, 1, 'L2 must stay visible under pending L1');
  assert.equal(tree.allLevels[3].length, 1);
  assert.equal(tree.allLevels[4].length, 1);
  assert.equal(tree.allLevels[5].length, 1);
  assert.equal(tree.totalVerifiedReferrals, 5);
  assert.equal(tree.lifetimeTotalReferrals, 7);

  const pageL1VerifiedOnly = buildReferralMembersPagePayload('8000', allUsers, { level: 1, page: 1, limit: 10, graph });
  assert.equal(pageL1VerifiedOnly.members.length, 1);
  assert.equal(pageL1VerifiedOnly.members[0].statusLabel, 'Verified');

  const pageL1 = buildReferralMembersPagePayload('8000', allUsers, { level: 1, page: 1, limit: 10, includePending: true, graph });
  const byUsername = new Map(pageL1.members.map((m) => [m.username, m]));
  assert.equal(byUsername.get('user_8001').statusLabel, 'Pending');
  assert.equal(byUsername.get('user_8002').statusLabel, 'Re-verify');
  assert.equal(byUsername.get('user_8003').statusLabel, 'Verified');

  const dashboard = buildReferralDashboardPayload(root, allUsers, {}, { graph });
  assert.equal(dashboard.summary.totalVerifiedReferrals, 5);
  assert.equal(dashboard.summary.lifetimeTotalReferrals, 7);

  // Strictly verified direct L1 milestone counter must exclude pending, reverification_required, and L2-L5.
  assert.equal(countStrictVerifiedDirectReferrals('8000', allUsers), 1);
  const ms = buildReferralMilestoneStatus(root, allUsers);
  assert.equal(ms.verifiedDirectReferralCount, 1);
  assert.equal(ms.milestones.task_ref_50.eligible, false);
  assert.equal(ms.milestones.task_ref_100.eligible, false);

  // Admin endpoint returns live verified & lifetime counts.
  const kv = createSharedKV({
    'zenivora:tasks:config': DEFAULT_TASKS,
    'zenivora:users:index': allUsers.map((u) => u.userId),
    ...Object.fromEntries(allUsers.map((u) => [`zenivora:user:${u.userId}`, u]))
  });
  const env = makeEnv(kv);
  const adminRes = await workerFetch(env, '/api/admin/referrals', {
    headers: { 'X-Admin-Secret': TEST_ADMIN_SECRET }
  });
  assert.equal(adminRes.status, 200);
  const adminData = await adminRes.json();
  const rootRow = adminData.referrers.find((r) => r.userId === '8000');
  assert.ok(rootRow);
  assert.equal(rootRow.totalVerifiedReferrals, 5);
  assert.equal(rootRow.lifetimeTotalReferrals, 7);
  assert.equal(rootRow.totalReferrals, 5);
});

test('12: Free withdrawals disabled (0 lifetime) and milestone rewards require personal deposit before withdrawal', () => {
  assert.equal(FREE_LIFETIME_WITHDRAWAL_LIMIT, 0);
  const user = makeUser('9001', {
    balance: 1.5,
    claimedTasks: ['task_ref_50'],
    tasks: { task_ref_50: { verified: true, claimed: true, reward: 1.0 } },
    rewardHistory: [{ id: 'TASK_MILE:task_ref_50:9001', type: 'task_milestone', taskId: 'task_ref_50', amount: 1.0, status: 'completed', userId: '9001' }],
    withdrawals: [
      { id: 'W1', userId: '9001', amount: 0.2, status: 'Paid' },
      { id: 'W2', userId: '9001', amount: 0.2, status: 'Paid' },
      { id: 'W3', userId: '9001', amount: 0.2, status: 'Paid' }
    ]
  });
  const elig = getWithdrawalEligibility(user, user.withdrawals);
  assert.equal(elig.usedFreeWithdrawals, 3);
  assert.equal(elig.remainingFreeWithdrawals, 0);
  assert.equal(elig.milestoneRewardEarned, 1.0);
  assert.equal(elig.milestoneRewardWithdrawable, 0);
  assert.equal(elig.canWithdraw, false);
  assert.equal(elig.reason, 'PERSONAL_DEPOSIT_REQUIRED');
});
