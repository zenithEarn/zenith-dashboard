import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import vm from 'node:vm';
import worker, { ReferralGiftCoordinator } from '../worker.js';
import { createDurableObjectNamespace } from './test-do-helper.js';
import {
  hasConfirmedTelegramJoin,
  syncMandatoryTasksFromVerifiedTasks,
  getReferralVerificationStatusPayload
} from './referrals.js';

const TEST_BOT_TOKEN = '123456789:TEST_BOT_TOKEN_NOT_REAL_SECRET_XYZ';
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
  return {
    store,
    async get(key, type) {
      const val = store.get(key);
      if (val === undefined) return null;
      return type === 'json' ? JSON.parse(val) : val;
    },
    async put(key, val) {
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

function signTelegramInitData(user, botToken = TEST_BOT_TOKEN, authDateSec = Math.floor(Date.now() / 1000)) {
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
    giftPacksAvailable: 0,
    giftPackStats: { totalAwarded: 0, totalOpened: 0, totalRewards: 0 },
    ...overrides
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

function extractScriptFn(html, fnName) {
  const start = html.indexOf(`function ${fnName}(`);
  assert.notEqual(start, -1, `Expected ${fnName} in index.html`);
  const bodyStart = html.indexOf('{', start);
  let depth = 0;
  for (let i = bodyStart; i < html.length; i++) {
    if (html[i] === '{') depth++;
    else if (html[i] === '}') {
      depth--;
      if (depth === 0) return html.slice(start, i + 1);
    }
  }
  throw new Error(`Unclosed function ${fnName}`);
}

test('1: Old claimed/verified tasks CANNOT create Verified status or backfill mandatoryTasks', async () => {
  const uid = '910001';
  const now = Date.now();
  const userWithOldClaims = makeUser(uid, {
    tasks: {
      task_channel: { verified: true, claimed: true },
      task_group: { verified: true, claimed: true }
    },
    claimedTasks: ['task_channel', 'task_group'],
    referralData: { referredBy: null, referrals: [], mandatoryTasks: {} }
  });

  // Helper must be a strict no-op
  assert.equal(syncMandatoryTasksFromVerifiedTasks(userWithOldClaims, now), false);
  assert.deepEqual(userWithOldClaims.referralData.mandatoryTasks, {});

  // Payload helper must never trust historical tasks
  const payload = getReferralVerificationStatusPayload(userWithOldClaims, DEFAULT_TASKS_CONFIG, { botConfigured: true });
  assert.equal(payload.channel.joined, false);
  assert.equal(payload.channel.verified, false);
  assert.equal(payload.group.joined, false);
  assert.equal(payload.group.verified, false);
  assert.equal(payload.liveChecked, false);
  assert.equal(payload.liveCheckOk, false);

  // Even synthetic mandatoryTasks lacking real telegramStatus must not pass
  assert.equal(hasConfirmedTelegramJoin({ joined: true, verified: true, status: 'verified' }), false);
  assert.equal(hasConfirmedTelegramJoin({ joined: true, verified: true, status: 'verified', telegramStatus: 'left' }), false);
  assert.equal(hasConfirmedTelegramJoin({ joined: false, verified: false, status: 'not_joined', telegramStatus: 'member' }), false);
  assert.equal(hasConfirmedTelegramJoin({ joined: true, verified: true, status: 'verified', telegramStatus: 'member' }), true);

  // Live GET /api/referrals/verification-status rejects old claims when Telegram says 'left'
  const kv = makeMockKV({
    'zenivora:tasks:config': DEFAULT_TASKS_CONFIG,
    [`zenivora:user:${uid}`]: userWithOldClaims
  });
  const env = { ZENIVORA_KV: kv, REFERRAL_GIFT_DO: createDurableObjectNamespace(ReferralGiftCoordinator), TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN };
  const initData = signTelegramInitData({ id: Number(uid), first_name: 'OldClaim' });

  await withMockFetch(async () => new Response(JSON.stringify({
    ok: true,
    result: { status: 'left', user: { id: Number(uid), is_bot: false } }
  }), { status: 200 }), async () => {
    const res = await worker.fetch(new Request(`https://example.test/api/referrals/verification-status?userId=${uid}`, {
      method: 'GET',
      headers: { 'X-Telegram-Init-Data': initData }
    }), env);
    const data = await res.json();
    assert.equal(res.status, 200);
    assert.equal(data.ok, true);
    assert.equal(data.liveChecked, true);
    assert.equal(data.referralVerification.liveChecked, true);
    assert.equal(data.referralVerification.liveCheckOk, true);
    assert.equal(data.referralVerification.channel.joined, false);
    assert.equal(data.referralVerification.channel.verified, false);
    assert.equal(data.referralVerification.group.joined, false);
    assert.equal(data.referralVerification.group.verified, false);
  });
});

test('2: User who left either @ZenivoraUpdate or @ZenivoraCommunity becomes Unverified on live re-check', async () => {
  const refId = '910002';
  const uid = '910003';
  const now = Date.now();
  const kv = makeMockKV({
    'zenivora:tasks:config': DEFAULT_TASKS_CONFIG,
    [`zenivora:user:${refId}`]: makeUser(refId),
    [`zenivora:user:${uid}`]: makeUser(uid, {
      tasks: {
        task_channel: { verified: true, claimed: true },
        task_group: { verified: true, claimed: true }
      },
      claimedTasks: ['task_channel', 'task_group'],
      referralData: {
        referredBy: refId,
        referredAt: now - 60000,
        verified: true,
        verifiedAt: now - 30000,
        commissionEligible: true,
        status: 'verified',
        mandatoryTasks: {
          channel: { status: 'verified', joined: true, verified: true, telegramStatus: 'member', checkedAt: now - 20000 },
          group: { status: 'verified', joined: true, verified: true, telegramStatus: 'member', checkedAt: now - 20000 }
        },
        referrals: []
      }
    })
  });
  const env = { ZENIVORA_KV: kv, REFERRAL_GIFT_DO: createDurableObjectNamespace(ReferralGiftCoordinator), TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN };
  const initData = signTelegramInitData({ id: Number(uid), first_name: 'Leaver' });

  await withMockFetch(async (url) => {
    const chatId = new URL(String(url)).searchParams.get('chat_id');
    const tgStatus = chatId === '@ZenivoraUpdate' ? 'left' : 'member';
    return new Response(JSON.stringify({
      ok: true,
      result: { status: tgStatus, user: { id: Number(uid), is_bot: false } }
    }), { status: 200 });
  }, async () => {
    const res = await worker.fetch(new Request(`https://example.test/api/referrals/verification-status?userId=${uid}`, {
      method: 'GET',
      headers: { 'X-Telegram-Init-Data': initData }
    }), env);
    const data = await res.json();
    assert.equal(res.status, 200);
    assert.equal(data.referralVerification.liveChecked, true);
    assert.equal(data.referralVerification.liveCheckOk, true);
    assert.equal(data.referralVerification.channel.joined, false);
    assert.equal(data.referralVerification.channel.verified, false);
    assert.equal(data.referralVerification.group.joined, true);
    assert.equal(data.referralVerification.verified, false);
    assert.equal(data.referralVerification.reverificationRequired, true);
    assert.equal(data.referralVerification.commissionEligible, false);

    const persisted = JSON.parse(kv.store.get(`zenivora:user:${uid}`));
    assert.equal(persisted.referralData.status, 'reverification_required');
    assert.equal(persisted.referralData.commissionEligible, false);
    assert.ok(persisted.referralData.membershipRevokedAt > 0);
  });

  // Also test non-referred user leaving group via POST /api/referrals/verify-membership
  const nonRefId = '910004';
  kv.store.set(`zenivora:user:${nonRefId}`, JSON.stringify(makeUser(nonRefId, {
    referralData: {
      referredBy: null,
      referrals: [],
      mandatoryTasks: {
        channel: { status: 'verified', joined: true, verified: true, telegramStatus: 'member', checkedAt: now - 5000 },
        group: { status: 'verified', joined: true, verified: true, telegramStatus: 'member', checkedAt: now - 5000 }
      }
    }
  })));
  const nonRefInit = signTelegramInitData({ id: Number(nonRefId), first_name: 'LeftGroup' });

  await withMockFetch(async (url) => {
    const chatId = new URL(String(url)).searchParams.get('chat_id');
    const tgStatus = chatId === '@ZenivoraCommunity' ? 'kicked' : 'member';
    return new Response(JSON.stringify({
      ok: true,
      result: { status: tgStatus, user: { id: Number(nonRefId), is_bot: false } }
    }), { status: 200 });
  }, async () => {
    const res = await worker.fetch(new Request('https://example.test/api/referrals/verify-membership', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Telegram-Init-Data': nonRefInit,
        'CF-Connecting-IP': '198.51.100.22'
      },
      body: JSON.stringify({ userId: nonRefId, initData: nonRefInit })
    }), env);
    const data = await res.json();
    assert.equal(res.status, 403);
    assert.equal(data.ok, false);
    assert.equal(data.error, 'MEMBERSHIP_INCOMPLETE');
    assert.deepEqual(data.incompleteTasks, ['group']);
    assert.equal(data.referralVerification.group.joined, false);
    assert.equal(data.referralVerification.group.verified, false);
  });
});

test('3: Both current memberships confirmed via live Telegram getChatMember produce Verified', async () => {
  const uid = '910005';
  const kv = makeMockKV({
    'zenivora:tasks:config': DEFAULT_TASKS_CONFIG,
    [`zenivora:user:${uid}`]: makeUser(uid)
  });
  const env = { ZENIVORA_KV: kv, REFERRAL_GIFT_DO: createDurableObjectNamespace(ReferralGiftCoordinator), TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN };
  const initData = signTelegramInitData({ id: Number(uid), first_name: 'Alice', username: 'alice' });
  const calledChats = [];

  await withMockFetch(async (url) => {
    const parsed = new URL(String(url));
    assert.ok(parsed.pathname.includes('/getChatMember'), 'Expected Telegram getChatMember call');
    calledChats.push(parsed.searchParams.get('chat_id'));
    return new Response(JSON.stringify({
      ok: true,
      result: { status: 'member', user: { id: Number(uid), is_bot: false } }
    }), { status: 200 });
  }, async () => {
    const getRes = await worker.fetch(new Request(`https://example.test/api/referrals/verification-status?userId=${uid}`, {
      method: 'GET',
      headers: { 'X-Telegram-Init-Data': initData }
    }), env);
    const getData = await getRes.json();
    assert.equal(getRes.status, 200);
    assert.equal(getData.ok, true);
    assert.equal(getData.liveChecked, true);
    assert.equal(getData.referralVerification.liveChecked, true);
    assert.equal(getData.referralVerification.liveCheckOk, true);
    assert.equal(getData.referralVerification.channel.joined, true);
    assert.equal(getData.referralVerification.channel.verified, true);
    assert.equal(getData.referralVerification.channel.telegramStatus, 'member');
    assert.equal(getData.referralVerification.group.joined, true);
    assert.equal(getData.referralVerification.group.verified, true);
    assert.equal(getData.referralVerification.group.telegramStatus, 'member');
    assert.equal(calledChats.includes('@ZenivoraUpdate'), true);
    assert.equal(calledChats.includes('@ZenivoraCommunity'), true);

    const postRes = await worker.fetch(new Request('https://example.test/api/referrals/verify-membership', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Telegram-Init-Data': initData,
        'CF-Connecting-IP': '198.51.100.11'
      },
      body: JSON.stringify({ userId: uid, initData })
    }), env);
    const postData = await postRes.json();
    assert.equal(postRes.status, 200);
    assert.equal(postData.ok, true);
    assert.equal(postData.hasReferrer, false);
    assert.deepEqual(postData.incompleteTasks, []);
    assert.equal(postData.referralVerification.liveChecked, true);
    assert.equal(postData.referralVerification.liveCheckOk, true);
    assert.equal(postData.referralVerification.channel.verified, true);
    assert.equal(postData.referralVerification.group.verified, true);
  });
});

test('4: Telegram API errors and BOT_PERMISSION_ERROR never produce false Verified and leak no token', async () => {
  const uid = '910031';
  const now = Date.now();
  const kv = makeMockKV({
    'zenivora:tasks:config': DEFAULT_TASKS_CONFIG,
    [`zenivora:user:${uid}`]: makeUser(uid, {
      referralData: {
        referredBy: null,
        referrals: [],
        mandatoryTasks: {
          channel: { status: 'verified', joined: true, verified: true, telegramStatus: 'member', checkedAt: now - 5000 },
          group: { status: 'verified', joined: true, verified: true, telegramStatus: 'member', checkedAt: now - 5000 }
        }
      }
    })
  });
  const env = { ZENIVORA_KV: kv, REFERRAL_GIFT_DO: createDurableObjectNamespace(ReferralGiftCoordinator), TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN };
  const initData = signTelegramInitData({ id: Number(uid), first_name: 'Perm' });

  await withMockFetch(async () => new Response(JSON.stringify({
    ok: false,
    error_code: 400,
    description: 'Bad Request: need administrator rights in the channel chat'
  }), { status: 400 }), async () => {
    const getRes = await worker.fetch(new Request(`https://example.test/api/referrals/verification-status?userId=${uid}`, {
      method: 'GET',
      headers: { 'X-Telegram-Init-Data': initData }
    }), env);
    const getRaw = await getRes.text();
    const getData = JSON.parse(getRaw);
    assert.equal(getRes.status, 503);
    assert.equal(getData.ok, false);
    assert.equal(getData.verified, false);
    assert.equal(getData.liveChecked, false);
    assert.equal(getData.error, 'BOT_PERMISSION_ERROR');
    assert.equal(getRaw.includes(TEST_BOT_TOKEN), false);
    assert.equal(getData.referralVerification.liveChecked, false);
    assert.equal(getData.referralVerification.liveCheckOk, false);
    assert.equal(getData.referralVerification.liveCheckError, 'BOT_PERMISSION_ERROR');

    const postRes = await worker.fetch(new Request('https://example.test/api/referrals/verify-membership', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Telegram-Init-Data': initData,
        'CF-Connecting-IP': '198.51.100.14'
      },
      body: JSON.stringify({ userId: uid, initData })
    }), env);
    const postRaw = await postRes.text();
    const postData = JSON.parse(postRaw);
    assert.equal(postRes.status, 503);
    assert.equal(postData.ok, false);
    assert.equal(postData.verified, false);
    assert.equal(postData.error, 'BOT_PERMISSION_ERROR');
    assert.equal(postRaw.includes(TEST_BOT_TOKEN), false);
  });
});

test('5: Historical task rewards, claimed flags, balances, and rewardHistory stay unchanged on NOT_JOINED', async () => {
  const uid = '910035';
  const rewardHistory = [
    { id: 'TASK-CH-1', type: 'task', taskId: 'task_channel', amount: 0.05, claimedAt: Date.now() - 100000 },
    { id: 'TASK-GR-1', type: 'task', taskId: 'task_group', amount: 0.05, claimedAt: Date.now() - 90000 }
  ];
  const kv = makeMockKV({
    'zenivora:tasks:config': DEFAULT_TASKS_CONFIG,
    [`zenivora:user:${uid}`]: makeUser(uid, {
      balance: 1.25,
      totalEarned: 1.25,
      tasks: {
        task_channel: { verified: true, claimed: true, reward: 0.05 },
        task_group: { verified: true, claimed: true, reward: 0.05 }
      },
      claimedTasks: ['task_channel', 'task_group'],
      rewardHistory
    })
  });
  const env = { ZENIVORA_KV: kv, REFERRAL_GIFT_DO: createDurableObjectNamespace(ReferralGiftCoordinator), TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN };
  const initData = signTelegramInitData({ id: Number(uid), first_name: 'HistoryKeeper' });

  await withMockFetch(async () => new Response(JSON.stringify({
    ok: true,
    result: { status: 'left', user: { id: Number(uid), is_bot: false } }
  }), { status: 200 }), async () => {
    const res = await worker.fetch(new Request(`https://example.test/api/referrals/verification-status?userId=${uid}`, {
      method: 'GET',
      headers: { 'X-Telegram-Init-Data': initData }
    }), env);
    const data = await res.json();
    assert.equal(res.status, 200);
    assert.equal(data.referralVerification.channel.joined, false);
    assert.equal(data.referralVerification.group.joined, false);

    // Early return in POST /api/tasks/verify must also return 403 NOT_JOINED without deleting history
    const taskRes = await worker.fetch(new Request('https://example.test/api/tasks/verify', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Telegram-Init-Data': initData,
        'CF-Connecting-IP': '198.51.100.35'
      },
      body: JSON.stringify({ userId: uid, taskId: 'task_channel', initData })
    }), env);
    const taskData = await taskRes.json();
    assert.equal(taskRes.status, 403);
    assert.equal(taskData.ok, false);
    assert.equal(taskData.joined, false);
    assert.equal(taskData.error, 'NOT_JOINED');

    const persisted = JSON.parse(kv.store.get(`zenivora:user:${uid}`));
    assert.equal(persisted.balance, 1.25);
    assert.equal(persisted.totalEarned, 1.25);
    assert.deepEqual(persisted.claimedTasks, ['task_channel', 'task_group']);
    assert.equal(persisted.tasks.task_channel.claimed, true);
    assert.equal(persisted.tasks.task_group.claimed, true);
    assert.equal(persisted.rewardHistory.length, 2);
    assert.equal(persisted.rewardHistory[0].id, 'TASK-CH-1');
    assert.equal(persisted.rewardHistory[1].id, 'TASK-GR-1');
  });
});

test('6: Referred users cannot auto-verify from synthetic membership or old task claims', async () => {
  const refId = '910050';
  const uid = '910051';
  const kv = makeMockKV({
    'zenivora:tasks:config': DEFAULT_TASKS_CONFIG,
    [`zenivora:user:${refId}`]: makeUser(refId),
    [`zenivora:user:${uid}`]: makeUser(uid, {
      tasks: {
        task_channel: { verified: true, claimed: true },
        task_group: { verified: true, claimed: true }
      },
      claimedTasks: ['task_channel', 'task_group'],
      referralData: {
        referredBy: refId,
        referredAt: Date.now() - 10000,
        verified: false,
        status: 'pending',
        // Missing telegramStatus on group => synthetic, must NOT satisfy auto-verify
        mandatoryTasks: {
          group: { status: 'joined', joined: true, verified: false }
        },
        referrals: []
      }
    })
  });
  const env = { ZENIVORA_KV: kv, REFERRAL_GIFT_DO: createDurableObjectNamespace(ReferralGiftCoordinator), TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN };
  const initData = signTelegramInitData({ id: Number(uid), first_name: 'SynthRef' });

  await withMockFetch(async () => new Response(JSON.stringify({
    ok: true,
    result: { status: 'member', user: { id: Number(uid), is_bot: false } }
  }), { status: 200 }), async () => {
    const res = await worker.fetch(new Request('https://example.test/api/tasks/verify', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Telegram-Init-Data': initData,
        'CF-Connecting-IP': '198.51.100.51'
      },
      body: JSON.stringify({ userId: uid, taskId: 'task_channel', initData })
    }), env);
    const data = await res.json();
    assert.equal(res.status, 200);
    assert.equal(data.ok, true);
    assert.equal(data.referralAutoVerified, false);

    const persisted = JSON.parse(kv.store.get(`zenivora:user:${uid}`));
    assert.equal(persisted.referralData.verified, false);
    assert.equal(persisted.referralData.status, 'pending');
    assert.equal(persisted.referralData.mandatoryTasks.channel.telegramStatus, 'member');
  });
});

test('7: CAPTCHA_ADDITIONAL_REQUIRED, RISK_BLOCKED, and expired Telegram auth remain enforced', async () => {
  const refId = '910010';
  const medId = '910011';
  const highId = '910021';
  const expId = '910041';
  const kv = makeMockKV({
    'zenivora:tasks:config': DEFAULT_TASKS_CONFIG,
    [`zenivora:user:${refId}`]: makeUser(refId),
    [`zenivora:user:${medId}`]: makeUser(medId, {
      referralData: { referredBy: refId, referredAt: Date.now() - 10000, verified: false, status: 'pending', mandatoryTasks: {}, referrals: [] },
      security: { failedCaptchaAttempts: 2, captchaVerified: false }
    }),
    [`zenivora:user:${highId}`]: makeUser(highId, {
      referralData: { referredBy: refId, referredAt: Date.now() - 10000, verified: false, status: 'pending', mandatoryTasks: {}, referrals: [] },
      security: { riskLevel: 'HIGH', blockedByRisk: true, failedCaptchaAttempts: 6, telegramIsBot: true }
    }),
    [`zenivora:user:${expId}`]: makeUser(expId)
  });
  const env = {
    ZENIVORA_KV: kv,
    REFERRAL_GIFT_DO: createDurableObjectNamespace(ReferralGiftCoordinator),
    TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN,
    TURNSTILE_SITE_KEY: '0x4AAAAAAATestSiteKey',
    TURNSTILE_SECRET_KEY: '0x4AAAAAAATestSecretKey'
  };

  await withMockFetch(async () => new Response(JSON.stringify({
    ok: true,
    result: { status: 'member', user: { id: Number(medId), is_bot: false } }
  }), { status: 200 }), async () => {
    const medInit = signTelegramInitData({ id: Number(medId), first_name: 'Med' });
    const medRes = await worker.fetch(new Request('https://example.test/api/referrals/verify-membership', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': medInit, 'CF-Connecting-IP': '198.51.100.12' },
      body: JSON.stringify({ userId: medId, initData: medInit })
    }), env);
    const medData = await medRes.json();
    assert.equal(medRes.status, 403);
    assert.equal(medData.error, 'CAPTCHA_ADDITIONAL_REQUIRED');
    assert.equal(medData.requiresAdditionalCaptcha, true);
    assert.equal(medData.verified, false);
  });

  await withMockFetch(async () => new Response(JSON.stringify({
    ok: true,
    result: { status: 'member', user: { id: Number(highId), is_bot: false } }
  }), { status: 200 }), async () => {
    const highInit = signTelegramInitData({ id: Number(highId), first_name: 'Risky' });
    const highRes = await worker.fetch(new Request('https://example.test/api/referrals/verify-membership', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': highInit, 'CF-Connecting-IP': '198.51.100.13' },
      body: JSON.stringify({ userId: highId, initData: highInit })
    }), env);
    const highData = await highRes.json();
    assert.equal(highRes.status, 403);
    assert.equal(highData.error, 'RISK_BLOCKED');
    assert.equal(highData.blockedByRisk, true);
    assert.equal(highData.verified, false);
  });

  const expiredAuthDate = Math.floor(Date.now() / 1000) - (7 * 24 * 3600);
  const expiredInitData = signTelegramInitData({ id: Number(expId), first_name: 'Expired' }, TEST_BOT_TOKEN, expiredAuthDate);
  const expRes = await worker.fetch(new Request('https://example.test/api/referrals/verify-membership', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': expiredInitData, 'CF-Connecting-IP': '198.51.100.15' },
    body: JSON.stringify({ userId: expId, initData: expiredInitData })
  }), env);
  const expData = await expRes.json();
  assert.equal(expRes.status, 401);
  assert.equal(expData.ok, false);
  assert.notEqual(expData.verified, true);
});

test('8: Normal low-risk Profile refresh performs live checks without triggering CAPTCHA', async () => {
  const refId = '910060';
  const uid = '910061';
  const kv = makeMockKV({
    'zenivora:tasks:config': DEFAULT_TASKS_CONFIG,
    [`zenivora:user:${refId}`]: makeUser(refId),
    [`zenivora:user:${uid}`]: makeUser(uid, {
      referralData: {
        referredBy: refId,
        referredAt: Date.now() - 20000,
        verified: false,
        status: 'pending',
        mandatoryTasks: {},
        referrals: []
      },
      security: { riskLevel: 'LOW', failedCaptchaAttempts: 0, captchaVerified: false }
    })
  });
  const env = {
    ZENIVORA_KV: kv,
    REFERRAL_GIFT_DO: createDurableObjectNamespace(ReferralGiftCoordinator),
    TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN,
    TURNSTILE_SITE_KEY: '0x4AAAAAAATestSiteKey',
    TURNSTILE_SECRET_KEY: '0x4AAAAAAATestSecretKey'
  };
  const initData = signTelegramInitData({ id: Number(uid), first_name: 'LowRisk' });
  let getChatMemberCalls = 0;

  await withMockFetch(async (url) => {
    const u = String(url);
    assert.equal(u.includes('turnstile'), false, 'Profile refresh must NEVER call Turnstile siteverify');
    assert.ok(u.includes('/getChatMember'), 'Expected Telegram getChatMember call');
    getChatMemberCalls++;
    return new Response(JSON.stringify({
      ok: true,
      result: { status: 'member', user: { id: Number(uid), is_bot: false } }
    }), { status: 200 });
  }, async () => {
    const res = await worker.fetch(new Request(`https://example.test/api/referrals/verification-status?userId=${uid}`, {
      method: 'GET',
      headers: { 'X-Telegram-Init-Data': initData }
    }), env);
    const data = await res.json();
    assert.equal(res.status, 200);
    assert.equal(data.ok, true);
    assert.equal(data.liveChecked, true);
    assert.equal(getChatMemberCalls, 2);
    assert.equal(data.error, undefined);
    assert.equal(data.requiresAdditionalCaptcha, undefined);
    assert.equal(data.referralVerification.requiresAdditionalCaptcha, false);
  });
});

test('9: worker.js, _worker.js, server.js, and frontend enforce strict live-check parity', () => {
  const workerSrc = fs.readFileSync('worker.js', 'utf8');
  const pagesWorkerSrc = fs.readFileSync('_worker.js', 'utf8');
  const serverSrc = fs.readFileSync('server.js', 'utf8');
  const referralsSrc = fs.readFileSync('lib/referrals.js', 'utf8');
  const html = fs.readFileSync('index.html', 'utf8');

  const shaWorker = crypto.createHash('sha256').update(workerSrc).digest('hex');
  const shaPagesWorker = crypto.createHash('sha256').update(pagesWorkerSrc).digest('hex');
  assert.equal(shaWorker, shaPagesWorker, 'worker.js and _worker.js must be byte-for-byte identical');

  // No historical fallback remains in referrals, worker, or server
  assert.equal(referralsSrc.includes('taskFallbackVerified'), false);
  assert.equal(workerSrc.includes('taskFallbackVerified'), false);
  assert.equal(serverSrc.includes('taskFallbackVerified'), false);
  assert.equal(workerSrc.includes("referredState.tasks?.task_channel?.verified === true"), false);
  assert.equal(serverSrc.includes("referredState.tasks?.task_channel?.verified === true"), false);

  // Strict live-check helpers and routes present in both runtimes
  assert.equal(workerSrc.includes('function hasConfirmedTelegramJoin('), true);
  assert.equal(serverSrc.includes('hasConfirmedTelegramJoin,'), true);
  assert.equal(workerSrc.includes('verifyBothMandatoryTelegramMembershipsKV(tasksConfig, auth.userId, env)'), true);
  assert.equal(serverSrc.includes('verifyBothMandatoryTelegramMemberships(tasksConfig, auth.userId)'), true);
  assert.equal(workerSrc.includes('liveChecked: false,'), true);
  assert.equal(serverSrc.includes('liveChecked: false,'), true);
  assert.equal(workerSrc.includes('liveChecked: true,'), true);
  assert.equal(serverSrc.includes('liveChecked: true,'), true);
  assert.equal(workerSrc.includes('let liveCheckedEarly = false;'), true);
  assert.equal(serverSrc.includes('let liveCheckedEarly = false;'), true);

  // Frontend requires liveChecked === true && liveCheckOk === true
  const code = [
    extractScriptFn(html, 'isProfileMembershipVerified'),
    extractScriptFn(html, 'classifyMembershipVerifyFailure'),
    extractScriptFn(html, 'isNonReferredMembershipSuccess')
  ].join('\n');
  const sandbox = {};
  vm.runInNewContext(code, sandbox);

  // Stale cached objects without liveChecked / liveCheckOk must NEVER render Verified
  assert.equal(sandbox.isProfileMembershipVerified({ hasReferrer: false, channel: { joined: true, verified: true }, group: { joined: true, verified: true } }), false);
  assert.equal(sandbox.isProfileMembershipVerified({ hasReferrer: false, liveChecked: true, liveCheckOk: false, channel: { joined: true, verified: true }, group: { joined: true, verified: true } }), false);
  assert.equal(sandbox.isProfileMembershipVerified({ hasReferrer: false, liveChecked: true, liveCheckOk: true, channel: { joined: true, verified: false }, group: { joined: true, verified: true } }), false);
  assert.equal(sandbox.isProfileMembershipVerified({ hasReferrer: false, liveChecked: true, liveCheckOk: true, channel: { joined: true, verified: true }, group: { joined: true, verified: true } }), true);
  assert.equal(sandbox.isProfileMembershipVerified({ hasReferrer: true, liveChecked: true, liveCheckOk: true, verified: true, status: 'verified', channel: { joined: true, verified: true }, group: { joined: true, verified: true } }), true);
  assert.equal(sandbox.isProfileMembershipVerified({ hasReferrer: true, liveChecked: true, liveCheckOk: true, verified: true, status: 'verified', blockedByRisk: true, channel: { joined: true, verified: true }, group: { joined: true, verified: true } }), false);
  assert.equal(sandbox.isProfileMembershipVerified({ hasReferrer: true, liveChecked: true, liveCheckOk: true, verified: true, status: 'verified', reverificationRequired: true, channel: { joined: true, verified: true }, group: { joined: true, verified: true } }), false);

  assert.equal(sandbox.isNonReferredMembershipSuccess(true, { ok: true, hasReferrer: false, verified: false, incompleteTasks: [] }), true);
  assert.equal(sandbox.isNonReferredMembershipSuccess(true, { ok: true, hasReferrer: false, verified: false, incompleteTasks: ['group'] }), false);

  const err401 = sandbox.classifyMembershipVerifyFailure(401, { error: 'TELEGRAM_VERIFICATION_REQUIRED' });
  assert.match(err401.text, /expired|reopen/i);
  const errPerm = sandbox.classifyMembershipVerifyFailure(503, { error: 'BOT_PERMISSION_ERROR' });
  assert.match(errPerm.text, /permission/i);
  const errRisk = sandbox.classifyMembershipVerifyFailure(403, { error: 'RISK_BLOCKED', blockedByRisk: true });
  assert.match(errRisk.text, /security review/i);
  const errCap = sandbox.classifyMembershipVerifyFailure(403, { error: 'CAPTCHA_ADDITIONAL_REQUIRED', requiresAdditionalCaptcha: true });
  assert.equal(errCap.type, 'info');
  const errInc = sandbox.classifyMembershipVerifyFailure(403, { error: 'MEMBERSHIP_INCOMPLETE', incompleteTasks: ['channel'] });
  assert.match(errInc.text, /@ZenivoraUpdate/);

  assert.equal(html.includes('id="profileRecheckVerifyBtn"'), true);
  assert.equal(html.includes('id="profileVerifyFeedback"'), true);
  assert.equal(html.includes('verifyReferralMembership({ source: \'profile\' })'), true);
});
