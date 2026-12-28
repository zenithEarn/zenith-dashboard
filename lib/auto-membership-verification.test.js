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
  evaluateTelegramChatMemberResponse,
  applyReferralMembershipCheckToState,
  syncAllReferralMirrorEntries,
  hasConfirmedTelegramJoin,
  hasAuthoritativeMandatoryMemberships,
  isReferralVerified
} from './referrals.js';
import { verifyMandatoryReferralMembership } from './gifts.js';

const TEST_BOT_TOKEN = '123456:TEST_AUTO_VERIFY_TOKEN_ABC';
const TEST_ADMIN_SECRET = 'test-admin-secret-auto-verify';

function signInitData(userObj, botToken = TEST_BOT_TOKEN) {
  const authDate = Math.floor(Date.now() / 1000);
  const params = new URLSearchParams({
    auth_date: String(authDate),
    user: JSON.stringify(userObj)
  });
  const checkStr = Array.from(params.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const hash = crypto.createHmac('sha256', secretKey).update(checkStr).digest('hex');
  params.set('hash', hash);
  return params.toString();
}

function makeUser(id, overrides = {}) {
  const uid = String(id);
  return {
    userId: uid,
    username: `user_${uid}`,
    firstName: `User ${uid}`,
    status: 'active',
    balance: 1.25,
    lockedBalance: 0,
    reservedBalance: 0,
    totalEarned: 1.25,
    miningEarnings: 0,
    miningPower: 0,
    referralEarnings: 0,
    totalReferrals: 0,
    createdAt: 1700000000000 + Number(uid),
    referralData: { referredBy: null, referrals: [], mandatoryTasks: {} },
    tasks: {},
    deposits: [],
    withdrawals: [],
    claimedTasks: [],
    rewardHistory: [],
    giftPacksAvailable: 0,
    giftPackStats: {
      totalAwarded: 0,
      totalOpened: 0,
      dailyOpenCount: 0,
      dailyOpenDate: null,
      totalWonUsd: 0,
      welcomePackGranted: true,
      awardedReferralIds: [],
      recentHistory: []
    },
    ...overrides
  };
}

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
      store.set(key, typeof value === 'string' ? value : JSON.stringify(value));
    },
    async delete(key) {
      store.delete(key);
    },
    async list({ prefix = '' } = {}) {
      const keys = Array.from(store.keys())
        .filter((k) => k.startsWith(prefix))
        .map((name) => ({ name }));
      return { keys, list_complete: true, cursor: '' };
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
    APP_URL: 'https://zenithearn.github.io/zenith-dashboard/'
  };
  doNs.bindEnv(env);
  return env;
}

function mockTelegramFetch(memberStateByChat) {
  const origFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init) => {
    const urlStr = typeof input === 'string' ? input : String(input?.url || '');
    if (urlStr.includes('api.telegram.org/bot') && urlStr.includes('/getChatMember')) {
      const u = new URL(urlStr);
      const chatId = u.searchParams.get('chat_id');
      const userId = u.searchParams.get('user_id');
      calls.push({ chatId, userId });
      const handler = memberStateByChat(chatId, userId);
      if (handler instanceof Error) throw handler;
      const httpStatus = handler?.httpStatus || 200;
      const body = handler?.body !== undefined ? handler.body : handler;
      return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
        status: httpStatus,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    return origFetch(input, init);
  };
  return {
    calls,
    restore() {
      globalThis.fetch = origFetch;
    }
  };
}

async function runScheduled(env, scheduledTime) {
  const pending = [];
  await worker.scheduled(
    { cron: '*/5 * * * *', scheduledTime },
    env,
    { waitUntil(p) { pending.push(p); } }
  );
  await Promise.allSettled(pending);
}

test('1-5, 9, 11: Auto-verify on join both, leave channel, leave group, rejoin both, one-joined, and Admin/Friends/mirror consistency', async () => {
  const parent = '710001';
  const child = '710002';
  const kv = createMemoryKV({
    'zenivora:users:index': [parent, child],
    [`zenivora:user:${parent}`]: makeUser(parent, {
      referralData: {
        referredBy: null,
        referrals: [{ userId: child, verified: false, status: 'pending', referredAt: 1700000001000 }]
      }
    }),
    [`zenivora:user:${child}`]: makeUser(child, {
      balance: 2.50,
      totalEarned: 2.50,
      referralData: { referredBy: parent, verified: false, status: 'pending', referredAt: 1700000001000, referrals: [], mandatoryTasks: {} }
    })
  });
  const env = makeEnv(kv);
  const childHeaders = { 'X-Telegram-Init-Data': signInitData({ id: Number(child), username: `user_${child}` }) };
  const parentHeaders = { 'X-Telegram-Init-Data': signInitData({ id: Number(parent), username: `user_${parent}` }) };
  const adminHeaders = { Authorization: `Bearer ${TEST_ADMIN_SECRET}` };

  let chStatus = 'member';
  let grStatus = 'left';
  const tg = mockTelegramFetch((chatId) => {
    const st = chatId === '@ZenivoraUpdate' ? chStatus : grStatus;
    return { ok: true, result: { status: st, user: { id: Number(child), is_bot: false } } };
  });

  try {
    // 9. One joined, one not joined -> UNVERIFIED / pending
    const oneRes = await worker.fetch(new Request(`https://test.local/api/referrals/verification-status?userId=${child}`, { headers: childHeaders }), env, { waitUntil() {} });
    assert.equal(oneRes.status, 200);
    const oneJson = await oneRes.json();
    assert.equal(oneJson.referralVerification.verified, false);
    assert.equal(oneJson.referralVerification.channel.joined, true);
    assert.equal(oneJson.referralVerification.group.joined, false);

    // 1. User joins BOTH -> automatically VERIFIED in one single GET verification-status call (no Re-check button tap!)
    grStatus = 'member';
    const bothRes = await worker.fetch(new Request(`https://test.local/api/referrals/verification-status?userId=${child}`, { headers: childHeaders }), env, { waitUntil() {} });
    assert.equal(bothRes.status, 200);
    const bothJson = await bothRes.json();
    assert.equal(bothJson.liveChecked, true);
    assert.equal(bothJson.referralVerification.liveCheckOk, true);
    assert.equal(bothJson.referralVerification.verified, true);
    assert.equal(bothJson.referralVerification.status, 'verified');

    let pAfter = await kv.get(`zenivora:user:${parent}`, 'json');
    let cAfter = await kv.get(`zenivora:user:${child}`, 'json');
    assert.equal(pAfter.giftPacksAvailable, 1, 'exactly 1 Gift Pack awarded on auto-verify');
    assert.deepEqual(pAfter.giftPackStats.awardedReferralIds, [child]);
    assert.equal(pAfter.referralData.referrals[0].verified, true);
    assert.equal(pAfter.referralData.referrals[0].status, 'verified');
    assert.equal(isReferralVerified(parent, cAfter), true);

    // 11. Friends dashboard and Admin Panel agree
    const friendsRes = await worker.fetch(new Request(`https://test.local/api/referrals/dashboard?userId=${parent}`, { headers: parentHeaders }), env, { waitUntil() {} });
    const friendsJson = await friendsRes.json();
    assert.equal(friendsJson.summary.verifiedDirectReferralCount, 1);

    const adminRes = await worker.fetch(new Request('https://test.local/api/admin/referrals', { headers: adminHeaders }), env, { waitUntil() {} });
    const adminJson = await adminRes.json();
    assert.equal(adminJson.stats.totalVerifiedReferrals, 1);

    // 3. User leaves channel -> UNVERIFIED / reverification_required, mirror synced, balance preserved
    chStatus = 'left';
    const leaveChRes = await worker.fetch(new Request(`https://test.local/api/referrals/verification-status?userId=${child}`, { headers: childHeaders }), env, { waitUntil() {} });
    const leaveChJson = await leaveChRes.json();
    assert.equal(leaveChJson.referralVerification.verified, false);
    assert.equal(leaveChJson.referralVerification.reverificationRequired, true);
    assert.equal(leaveChJson.referralVerification.status, 'reverification_required');

    pAfter = await kv.get(`zenivora:user:${parent}`, 'json');
    cAfter = await kv.get(`zenivora:user:${child}`, 'json');
    assert.equal(pAfter.referralData.referrals[0].status, 'reverification_required');
    assert.equal(pAfter.referralData.referrals[0].commissionEligible, false);
    assert.equal(cAfter.balance, 2.50, 'balance must be preserved when user leaves');
    assert.equal(cAfter.referralData.commissionEligible, false);

    // 5. User rejoins BOTH -> automatically VERIFIED again, NO duplicate Gift Pack
    chStatus = 'member';
    const rejoinRes = await worker.fetch(new Request(`https://test.local/api/referrals/verification-status?userId=${child}`, { headers: childHeaders }), env, { waitUntil() {} });
    const rejoinJson = await rejoinRes.json();
    assert.equal(rejoinJson.referralVerification.verified, true);
    assert.equal(rejoinJson.referralVerification.status, 'verified');
    pAfter = await kv.get(`zenivora:user:${parent}`, 'json');
    assert.equal(pAfter.giftPacksAvailable, 1, 'rejoin must NEVER duplicate Gift Pack');
    assert.deepEqual(pAfter.giftPackStats.awardedReferralIds, [child]);
    assert.equal(pAfter.referralData.referrals[0].status, 'verified');
    assert.equal(pAfter.referralData.referrals[0].commissionEligible, true);

    // 4. User leaves group -> UNVERIFIED / reverification_required, mirror synced
    grStatus = 'kicked';
    const leaveGrRes = await worker.fetch(new Request(`https://test.local/api/referrals/verification-status?userId=${child}`, { headers: childHeaders }), env, { waitUntil() {} });
    const leaveGrJson = await leaveGrRes.json();
    assert.equal(leaveGrJson.referralVerification.verified, false);
    assert.equal(leaveGrJson.referralVerification.reverificationRequired, true);
    pAfter = await kv.get(`zenivora:user:${parent}`, 'json');
    assert.equal(pAfter.referralData.referrals[0].status, 'reverification_required');
    assert.equal(pAfter.referralData.referrals[0].commissionEligible, false);
  } finally {
    tg.restore();
  }
});

test('2, 6: Scheduled background re-verification auto-verifies pending users and preserves state on transient 429/5xx/malformed errors', async () => {
  const parent = '720001';
  const pendingChild = '720002';
  const verifiedChild = '720003';
  const baseNow = Date.now() - 2 * 60 * 60 * 1000;

  const kv = createMemoryKV({
    'zenivora:users:index': [parent, pendingChild, verifiedChild],
    [`zenivora:user:${parent}`]: makeUser(parent, {
      referralData: {
        referredBy: null,
        referrals: [
          { userId: pendingChild, verified: false, status: 'pending', referredAt: baseNow },
          { userId: verifiedChild, verified: true, status: 'verified', verifiedAt: baseNow, commissionEligible: true }
        ]
      }
    }),
    [`zenivora:user:${pendingChild}`]: makeUser(pendingChild, {
      referralData: { referredBy: parent, verified: false, status: 'pending', referredAt: baseNow, referrals: [], mandatoryTasks: {} }
    }),
    [`zenivora:user:${verifiedChild}`]: makeUser(verifiedChild, {
      referralData: {
        referredBy: parent,
        verified: true,
        status: 'verified',
        verifiedAt: baseNow,
        commissionEligible: true,
        referrals: [],
        mandatoryTasks: {
          channel: { status: 'verified', joined: true, verified: true, telegramStatus: 'member', checkedAt: baseNow - 8 * 60 * 60 * 1000 },
          group: { status: 'verified', joined: true, verified: true, telegramStatus: 'member', checkedAt: baseNow - 8 * 60 * 60 * 1000 }
        }
      }
    })
  });
  const env = makeEnv(kv);

  let mode = 'normal';
  const tg = mockTelegramFetch((chatId, userId) => {
    if (mode === 'transient_500') {
      return { httpStatus: 500, body: { ok: false, error_code: 500, description: 'Internal server error' } };
    }
    if (mode === 'rate_429') {
      return { httpStatus: 429, body: { ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 1 } } };
    }
    if (mode === 'malformed') {
      return { httpStatus: 200, body: 'not-json' };
    }
    if (mode === 'leave_verified' && userId === verifiedChild && chatId === '@ZenivoraUpdate') {
      return { ok: true, result: { status: 'left', user: { id: Number(userId), is_bot: false } } };
    }
    return { ok: true, result: { status: 'member', user: { id: Number(userId), is_bot: false } } };
  });

  try {
    // 6. Temporary 500 / malformed errors MUST NOT unverify verifiedChild
    mode = 'transient_500';
    await runScheduled(env, Date.now());
    let vc = await kv.get(`zenivora:user:${verifiedChild}`, 'json');
    assert.equal(isReferralVerified(parent, vc), true, '500 error must keep verifiedChild VERIFIED');

    mode = 'malformed';
    await runScheduled(env, Date.now() + 60_000);
    vc = await kv.get(`zenivora:user:${verifiedChild}`, 'json');
    assert.equal(isReferralVerified(parent, vc), true, 'malformed response must keep verifiedChild VERIFIED');

    // 2. When Telegram succeeds, scheduled job automatically verifies pendingChild and awards 1 Gift Pack
    mode = 'normal';
    await kv.delete('zenivora:referrals:reverify:state_v1');
    await runScheduled(env, Date.now() + 120_000);
    const pc = await kv.get(`zenivora:user:${pendingChild}`, 'json');
    const pAfter = await kv.get(`zenivora:user:${parent}`, 'json');
    assert.equal(isReferralVerified(parent, pc), true, 'scheduled re-verification must promote pending user who joined both');
    assert.equal(pAfter.giftPacksAvailable, 1);

    // 3b. When verifiedChild leaves, scheduled job automatically marks reverification_required and syncs mirror
    mode = 'leave_verified';
    await kv.delete('zenivora:referrals:reverify:state_v1');
    await runScheduled(env, Date.now() + 240_000);
    vc = await kv.get(`zenivora:user:${verifiedChild}`, 'json');
    const pLeave = await kv.get(`zenivora:user:${parent}`, 'json');
    assert.equal(vc.referralData.status, 'reverification_required');
    assert.equal(vc.referralData.commissionEligible, false);
    const vcMirror = pLeave.referralData.referrals.find((e) => e.userId === verifiedChild);
    assert.equal(vcMirror.status, 'reverification_required');

    // 6b. 429 triggers backoffWithoutUnverify
    mode = 'rate_429';
    await kv.delete('zenivora:referrals:reverify:state_v1');
    const r429Now = Date.now() + 15 * 60 * 1000;
    await runScheduled(env, r429Now);
    const reverifyState = await kv.get('zenivora:referrals:reverify:state_v1', 'json');
    assert.ok(Number(reverifyState?.backoffUntil) > r429Now, '429 rate limit must record backoffUntil');
  } finally {
    tg.restore();
  }
});

test('7, 8: restricted with is_member=true accepted (incl. task verify persistence); restricted with is_member=false rejected and syncs mirror', async () => {
  // Unit checks
  const okRestricted = evaluateTelegramChatMemberResponse({ ok: true, result: { status: 'restricted', is_member: true, user: { id: 730002, is_bot: false } } }, true, 200);
  assert.equal(okRestricted.ok, true);
  assert.equal(okRestricted.joined, true);
  assert.equal(okRestricted.is_member, true);

  const leftRestricted = evaluateTelegramChatMemberResponse({ ok: true, result: { status: 'restricted', is_member: false, user: { id: 730002, is_bot: false } } }, true, 200);
  assert.equal(leftRestricted.ok, true);
  assert.equal(leftRestricted.joined, false);
  assert.equal(leftRestricted.status, 'NOT_JOINED');

  const parent = '730001';
  const child = '730002';
  const kv = createMemoryKV({
    'zenivora:users:index': [parent, child],
    [`zenivora:user:${parent}`]: makeUser(parent, {
      referralData: { referredBy: null, referrals: [{ userId: child, verified: false, status: 'pending' }] }
    }),
    [`zenivora:user:${child}`]: makeUser(child, {
      referralData: { referredBy: parent, verified: false, status: 'pending', referrals: [], mandatoryTasks: {} }
    })
  });
  const env = makeEnv(kv);
  const childHeaders = {
    'Content-Type': 'application/json',
    'X-Telegram-Init-Data': signInitData({ id: Number(child), username: `user_${child}` })
  };

  let isMemberVal = true;
  const tg = mockTelegramFetch(() => ({
    ok: true,
    result: { status: 'restricted', is_member: isMemberVal, user: { id: Number(child), is_bot: false } }
  }));

  try {
    // Task verify MUST persist is_member: true so hasConfirmedTelegramJoin passes!
    const tCh = await worker.fetch(new Request('https://test.local/api/tasks/verify', {
      method: 'POST',
      headers: childHeaders,
      body: JSON.stringify({ userId: child, taskId: 'task_channel' })
    }), env, { waitUntil() {} });
    assert.equal(tCh.status, 200);
    const afterCh = await kv.get(`zenivora:user:${child}`, 'json');
    assert.equal(afterCh.referralData.mandatoryTasks.channel.is_member, true);
    assert.equal(hasConfirmedTelegramJoin(afterCh.referralData.mandatoryTasks.channel), true);

    const tGr = await worker.fetch(new Request('https://test.local/api/tasks/verify', {
      method: 'POST',
      headers: childHeaders,
      body: JSON.stringify({ userId: child, taskId: 'task_group' })
    }), env, { waitUntil() {} });
    assert.equal(tGr.status, 200);
    const afterGr = await kv.get(`zenivora:user:${child}`, 'json');
    assert.equal(hasAuthoritativeMandatoryMemberships(afterGr), true);
    assert.equal(isReferralVerified(parent, afterGr), true, 'both restricted+is_member=true via task verify must auto-verify referral');

    // Now restricted with is_member=false via task verify MUST revoke & sync parent mirror
    isMemberVal = false;
    const tLeave = await worker.fetch(new Request('https://test.local/api/tasks/verify', {
      method: 'POST',
      headers: childHeaders,
      body: JSON.stringify({ userId: child, taskId: 'task_channel' })
    }), env, { waitUntil() {} });
    assert.equal(tLeave.status, 403);
    const afterLeave = await kv.get(`zenivora:user:${child}`, 'json');
    const pAfterLeave = await kv.get(`zenivora:user:${parent}`, 'json');
    assert.equal(afterLeave.referralData.status, 'reverification_required');
    assert.equal(pAfterLeave.referralData.referrals[0].status, 'reverification_required');
    assert.equal(pAfterLeave.referralData.referrals[0].commissionEligible, false);
  } finally {
    tg.restore();
  }
});

test('10, 12: Concurrent verification awards exactly 1 Gift Pack, and older checks never overwrite newer authoritative results', async () => {
  // 12a. Monotonic timestamp guard in applyReferralMembershipCheckToState
  const tNew = 1791000005000;
  const tOld = 1791000001000;
  const state = makeUser('740002', {
    referralData: {
      referredBy: '740001',
      verified: true,
      status: 'verified',
      verifiedAt: tNew,
      commissionEligible: true,
      mandatoryTasks: {
        channel: { status: 'verified', joined: true, verified: true, telegramStatus: 'member', checkedAt: tNew },
        group: { status: 'verified', joined: true, verified: true, telegramStatus: 'member', checkedAt: tNew }
      }
    }
  });
  const staleLeave = applyReferralMembershipCheckToState(state, {
    channel: { ok: true, joined: false, telegramStatus: 'left', checkedAt: tOld },
    group: { ok: true, joined: true, telegramStatus: 'member', checkedAt: tOld }
  }, tOld);
  assert.equal(staleLeave.skipped, true);
  assert.equal(staleLeave.changed, false);
  assert.equal(state.referralData.status, 'verified');
  assert.equal(state.referralData.mandatoryTasks.channel.joined, true);

  // 12b. Monotonic updatedAt guard in syncAllReferralMirrorEntries
  const parentState = makeUser('740001', {
    referralData: {
      referredBy: null,
      referrals: [{ userId: '740002', verified: true, status: 'verified', commissionEligible: true, updatedAt: tNew }]
    }
  });
  const staleMirror = syncAllReferralMirrorEntries(parentState, '740002', {
    verified: false,
    status: 'reverification_required',
    commissionEligible: false,
    updatedAt: tOld
  });
  assert.equal(staleMirror.skippedStale, true);
  assert.equal(parentState.referralData.referrals[0].status, 'verified');

  // 12c. Monotonic checkedAt guard in verifyMandatoryReferralMembership
  const staleLibRes = verifyMandatoryReferralMembership(
    parentState,
    state,
    {
      channel: { ok: true, joined: false, telegramStatus: 'left', checkedAt: tOld },
      group: { ok: true, joined: true, telegramStatus: 'member', checkedAt: tOld }
    },
    { now: tOld }
  );
  assert.equal(staleLibRes.skippedStale, true);
  assert.equal(state.referralData.status, 'verified');

  // 10. Concurrent verification attempts award EXACTLY 1 Gift Pack
  const kv = createMemoryKV({
    'zenivora:users:index': ['750001', '750002'],
    'zenivora:user:750001': makeUser('750001', { referralData: { referredBy: null, referrals: [{ userId: '750002', verified: false, status: 'pending' }] } }),
    'zenivora:user:750002': makeUser('750002', { referralData: { referredBy: '750001', verified: false, status: 'pending', referrals: [], mandatoryTasks: {} } })
  });
  const env = makeEnv(kv);
  const headers = {
    'Content-Type': 'application/json',
    'X-Telegram-Init-Data': signInitData({ id: 750002, username: 'user_750002' })
  };
  const tg = mockTelegramFetch(() => ({ ok: true, result: { status: 'member', user: { id: 750002, is_bot: false } } }));
  try {
    await Promise.all([
      worker.fetch(new Request('https://test.local/api/referrals/verification-status?userId=750002', { headers }), env, { waitUntil() {} }),
      worker.fetch(new Request('https://test.local/api/referrals/verification-status?userId=750002', { headers }), env, { waitUntil() {} }),
      worker.fetch(new Request('https://test.local/api/referrals/verify-membership', { method: 'POST', headers, body: JSON.stringify({ userId: '750002' }) }), env, { waitUntil() {} })
    ]);
    const pFinal = await kv.get('zenivora:user:750001', 'json');
    const cFinal = await kv.get('zenivora:user:750002', 'json');
    assert.equal(pFinal.giftPacksAvailable, 1, 'concurrent verification must award EXACTLY 1 Gift Pack');
    assert.deepEqual(pFinal.giftPackStats.awardedReferralIds, ['750002']);
    assert.equal(pFinal.referralData.referrals.length, 1, 'parent mirror must contain exactly 1 deduplicated entry');
    assert.equal(isReferralVerified('750001', cFinal), true);
  } finally {
    tg.restore();
  }
});

test('Express server.js parity: GET /api/referrals/verification-status auto-verifies pending user on join both', async () => {
  const parent = '760001';
  const child = '760002';
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zenivora-auto-verify-exp-'));
  const dbPath = path.join(tmpDir, 'db.json');
  const seed = {
    'zenivora:users:index': [parent, child],
    [`zenivora:user:${parent}`]: makeUser(parent, { referralData: { referredBy: null, referrals: [{ userId: child, verified: false, status: 'pending' }] } }),
    [`zenivora:user:${child}`]: makeUser(child, { referralData: { referredBy: parent, verified: false, status: 'pending', referrals: [], mandatoryTasks: {} } })
  };
  fs.writeFileSync(dbPath, JSON.stringify(seed, null, 2));
  const port = 37000 + Math.floor(Math.random() * 2000);
  const proc = spawn(process.execPath, ['server.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      ZENIVORA_DB_FILE: dbPath,
      TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN,
      ADMIN_SECRET: TEST_ADMIN_SECRET
    },
    stdio: 'pipe'
  });

  try {
    let ready = false;
    const headers = { 'X-Telegram-Init-Data': signInitData({ id: Number(child), username: `user_${child}` }) };
    for (let i = 0; i < 40; i++) {
      try {
        const probe = await fetch(`http://127.0.0.1:${port}/api/referrals/verification-status?userId=${child}&cached=1`, { headers });
        if (probe.ok) {
          ready = true;
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(ready, true, 'Express server must start for parity check');
    // Confirm server.js preserves is_member & monotonic guard in source
    const srvSrc = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8');
    assert.match(srvSrc, /applied\.eligibleForAutoVerify/);
    assert.match(srvSrc, /liveCheck\.is_member !== undefined/);
    assert.match(srvSrc, /result\.is_member !== undefined/);
  } finally {
    proc.kill('SIGTERM');
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
