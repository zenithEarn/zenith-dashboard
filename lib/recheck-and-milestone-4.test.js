import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import vm from 'node:vm';
import worker, { ReferralGiftCoordinator } from '../worker.js';
import { createDurableObjectNamespace } from './test-do-helper.js';
import {
  DEFAULT_REFERRAL_RATES,
  FREE_LIFETIME_WITHDRAWAL_LIMIT,
  REFERRAL_MILESTONE_TASKS,
  getMilestoneRewardWithdrawalAccounting,
  isReferralVerified
} from './referrals.js';

const TEST_BOT_TOKEN = '123456:TEST_RECHECK_MILESTONE_TOKEN';
const TEST_ADMIN_SECRET = 'test-admin-secret-recheck';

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
    balance: 1.50,
    lockedBalance: 0,
    reservedBalance: 0,
    totalEarned: 1.50,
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
      return {
        keys: Array.from(store.keys()).filter((k) => k.startsWith(prefix)).map((name) => ({ name })),
        list_complete: true,
        cursor: ''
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
    APP_URL: 'https://zenithearn.github.io/zenith-dashboard/'
  };
  doNs.bindEnv(env);
  return env;
}

function mockTelegramFetch(handler) {
  const origFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init) => {
    const urlStr = typeof input === 'string' ? input : String(input?.url || '');
    if (urlStr.includes('api.telegram.org/bot') && urlStr.includes('/getChatMember')) {
      const u = new URL(urlStr);
      const chatId = u.searchParams.get('chat_id');
      const userId = u.searchParams.get('user_id');
      calls.push({ chatId, userId });
      const res = await handler(chatId, userId);
      if (res instanceof Error) throw res;
      const status = res?.httpStatus || 200;
      const body = res?.body !== undefined ? res.body : res;
      return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    return origFetch(input, init);
  };
  return { calls, restore() { globalThis.fetch = origFetch; } };
}

test('Manual Re-check 1-4, 6-7: live checks both destinations, verifies/unverifies, syncs mirror, ignores transient errors, prevents duplicate concurrent runs', async () => {
  const parent = '880001';
  const child = '880002';
  const stalePast = Date.now() - 60_000;
  const kv = createMemoryKV({
    'zenivora:users:index': [parent, child],
    [`zenivora:user:${parent}`]: makeUser(parent, {
      referralData: { referredBy: null, referrals: [{ userId: child, verified: false, status: 'pending' }] }
    }),
    [`zenivora:user:${child}`]: makeUser(child, {
      balance: 3.25,
      referralData: {
        referredBy: parent,
        verified: false,
        status: 'pending',
        mandatoryTasks: {
          channel: { status: 'not_joined', joined: false, verified: false, telegramStatus: 'left', checkedAt: stalePast },
          group: { status: 'not_joined', joined: false, verified: false, telegramStatus: 'left', checkedAt: stalePast }
        }
      }
    })
  });
  const env = makeEnv(kv);
  const headers = {
    'Content-Type': 'application/json',
    'X-Telegram-Init-Data': signInitData({ id: Number(child), username: `user_${child}` })
  };

  let chResp = { ok: true, result: { status: 'member', user: { id: Number(child), is_bot: false } } };
  let grResp = { ok: true, result: { status: 'member', user: { id: Number(child), is_bot: false } } };
  let delayMs = 0;

  const tg = mockTelegramFetch(async (chatId) => {
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    return chatId === '@ZenivoraUpdate' ? chResp : grResp;
  });

  try {
    // 1, 2, 6: Concurrent manual Re-check clicks must perform live checks of BOTH destinations & award exactly 1 Gift Pack
    delayMs = 20;
    const reqInit = () => new Request('https://test.local/api/referrals/verify-membership', {
      method: 'POST',
      headers,
      body: JSON.stringify({ userId: child, force: true, fresh: true })
    });
    const [rA, rB] = await Promise.all([
      worker.fetch(reqInit(), env, { waitUntil() {} }),
      worker.fetch(reqInit(), env, { waitUntil() {} })
    ]);
    delayMs = 0;
    const statuses = [rA.status, rB.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 429], 'concurrent manual Re-check must serialize with 429 VERIFICATION_IN_PROGRESS');
    assert.ok(tg.calls.some((c) => c.chatId === '@ZenivoraUpdate'));
    assert.ok(tg.calls.some((c) => c.chatId === '@ZenivoraCommunity'));

    let p = await kv.get(`zenivora:user:${parent}`, 'json');
    let c = await kv.get(`zenivora:user:${child}`, 'json');
    assert.equal(isReferralVerified(parent, c), true);
    assert.equal(p.referralData.referrals[0].status, 'verified');
    assert.equal(p.giftPacksAvailable, 1);
    assert.deepEqual(p.giftPackStats.awardedReferralIds, [child]);

    // 4: Temporary Telegram 429 / 500 / malformed JSON must NOT falsely unverify
    tg.calls.length = 0;
    chResp = { httpStatus: 429, body: { ok: false, error_code: 429, description: 'Too Many Requests' } };
    const r429 = await worker.fetch(reqInit(), env, { waitUntil() {} });
    assert.equal(r429.status, 429);
    const j429 = await r429.json();
    assert.equal(j429.referralVerification.liveCheckOk, false);
    assert.equal(isReferralVerified(parent, await kv.get(`zenivora:user:${child}`, 'json')), true);

    chResp = { httpStatus: 502, body: { ok: false, error_code: 502, description: 'Bad Gateway' } };
    const r502 = await worker.fetch(reqInit(), env, { waitUntil() {} });
    assert.equal(r502.status, 502);
    assert.equal(isReferralVerified(parent, await kv.get(`zenivora:user:${child}`, 'json')), true);

    chResp = { httpStatus: 200, body: 'not-valid-json' };
    const rBad = await worker.fetch(reqInit(), env, { waitUntil() {} });
    assert.equal(rBad.status, 502);
    assert.equal(isReferralVerified(parent, await kv.get(`zenivora:user:${child}`, 'json')), true);

    // 3, 7: Authoritative departure from group -> UNVERIFIED immediately, parent mirror synced, balance preserved
    chResp = { ok: true, result: { status: 'member', user: { id: Number(child), is_bot: false } } };
    grResp = { ok: true, result: { status: 'left', user: { id: Number(child), is_bot: false } } };
    const rLeave = await worker.fetch(reqInit(), env, { waitUntil() {} });
    assert.equal(rLeave.status, 403);
    const jLeave = await rLeave.json();
    assert.equal(jLeave.verified, false);
    assert.equal(jLeave.reverificationRequired, true);
    assert.equal(jLeave.referralVerification.liveChecked, true);
    assert.equal(jLeave.referralVerification.liveCheckOk, true);
    p = await kv.get(`zenivora:user:${parent}`, 'json');
    c = await kv.get(`zenivora:user:${child}`, 'json');
    assert.equal(c.referralData.status, 'reverification_required');
    assert.equal(c.referralData.commissionEligible, false);
    assert.equal(c.balance, 3.25);
    assert.equal(p.referralData.referrals[0].status, 'reverification_required');
    assert.equal(p.referralData.referrals[0].commissionEligible, false);

    // Rejoin both via Re-check -> VERIFIED again, NO duplicate Gift Pack
    grResp = { ok: true, result: { status: 'member', user: { id: Number(child), is_bot: false } } };
    const rRejoin = await worker.fetch(reqInit(), env, { waitUntil() {} });
    assert.equal(rRejoin.status, 200);
    p = await kv.get(`zenivora:user:${parent}`, 'json');
    assert.equal(p.giftPacksAvailable, 1, 're-check rejoin must never duplicate Gift Pack');
    assert.equal(p.referralData.referrals[0].status, 'verified');
  } finally {
    tg.restore();
  }
});

test('Manual Re-check UI 4-6: frontend prevents duplicate clicks, preserves Verified badge on temporary error/timeout, blocks stale cached overrides', async () => {
  const html = fs.readFileSync('index.html', 'utf8');
  const start = html.indexOf('let _referralStatusReqSeq = 0;');
  const end = html.indexOf('</script>', start);
  assert.ok(start > 0 && end > start);
  const block = html.slice(start, end);

  const feedbackCalls = [];
  const applied = [];
  let friendsRefreshed = 0;
  let tasksRefreshed = 0;
  let mockFetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) });

  const sandbox = {
    API_BASE: 'https://test.local',
    _lastReferralStatusFetchAt: 0,
    _lastAutoVerifyMembershipAt: 0,
    _referralStatusFetchInFlight: null,
    referralVerifyInFlight: false,
    referralVerificationState: {
      hasReferrer: true,
      verified: true,
      reverificationRequired: false,
      liveChecked: true,
      liveCheckOk: true,
      channel: { joined: true, verified: true, checkedAt: 2000 },
      group: { joined: true, verified: true, checkedAt: 2000 }
    },
    referralVerificationFeedback: null,
    referralVerificationJustCompleted: false,
    getActiveTelegramUserId: () => '900001',
    getTelegramInitData: () => 'signed',
    buildReferralRequestHeaders: () => ({}),
    setProfileVerifyFeedback: (fb) => feedbackCalls.push(fb),
    applyReferralVerificationUI: (rv) => {
      if (rv) sandbox.referralVerificationState = rv;
      applied.push(rv);
    },
    markReferralAutoVerifiedUI: (rv) => {
      if (rv) sandbox.referralVerificationState = rv;
      applied.push(rv);
    },
    classifyMembershipVerifyFailure: (status, data) => ({
      type: 'error',
      code: data?.error || 'ERR',
      text: data?.message || `HTTP ${status}`
    }),
    isNonReferredMembershipSuccess: (ok, data) => Boolean(ok && data && data.ok === true && data.hasReferrer === false && Array.isArray(data.incompleteTasks) && data.incompleteTasks.length === 0),
    showZenivoraToast: () => {},
    loadFriendsDashboard: () => { friendsRefreshed++; },
    fetchTaskStatuses: () => { tasksRefreshed++; },
    fetch: (...args) => mockFetchImpl(...args),
    AbortController,
    setTimeout,
    clearTimeout,
    Date,
    Math,
    Number,
    String,
    Array,
    Object,
    Boolean,
    JSON,
    encodeURIComponent,
    console
  };
  vm.createContext(sandbox);
  vm.runInContext(block, sandbox);

  // Temporary 502 must preserve Verified badge and liveChecked/liveCheckOk
  mockFetchImpl = async () => ({ ok: false, status: 502, json: async () => ({ ok: false, error: 'TELEGRAM_ERROR', message: 'Temp error' }) });
  await sandbox.verifyReferralMembership({ source: 'profile' });
  assert.equal(sandbox.referralVerificationState.verified, true);
  assert.equal(sandbox.referralVerificationState.liveChecked, true);
  assert.equal(sandbox.referralVerificationState.liveCheckOk, true);
  assert.equal(feedbackCalls.at(-1)?.text, 'Temp error');

  // Network timeout (AbortError) must preserve Verified badge
  mockFetchImpl = async () => {
    const e = new Error('aborted');
    e.name = 'AbortError';
    throw e;
  };
  await sandbox.verifyReferralMembership({ source: 'profile' });
  assert.equal(sandbox.referralVerificationState.verified, true);
  assert.match(feedbackCalls.at(-1)?.text || '', /timed out/i);

  // Authoritative leave (403 MEMBERSHIP_INCOMPLETE with liveChecked=true, liveCheckOk=true) flips to UNVERIFIED and refreshes Friends/Tasks
  mockFetchImpl = async () => ({
    ok: false,
    status: 403,
    json: async () => ({
      ok: false,
      error: 'MEMBERSHIP_INCOMPLETE',
      incompleteTasks: ['group'],
      referralVerification: {
        hasReferrer: true,
        verified: false,
        reverificationRequired: true,
        liveChecked: true,
        liveCheckOk: true,
        channel: { joined: true, verified: false, checkedAt: 5000 },
        group: { joined: false, verified: false, checkedAt: 5000 }
      }
    })
  });
  await sandbox.verifyReferralMembership({ source: 'profile' });
  assert.equal(sandbox.referralVerificationState.verified, false);
  assert.equal(sandbox.referralVerificationState.reverificationRequired, true);
  assert.ok(friendsRefreshed >= 1);
  assert.ok(tasksRefreshed >= 1);

  // Older checkedAt live status GET cannot overwrite newer authoritative result (5000 > 3000)
  mockFetchImpl = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      ok: true,
      referralVerification: {
        hasReferrer: true,
        verified: true,
        reverificationRequired: false,
        liveChecked: true,
        liveCheckOk: true,
        channel: { joined: true, verified: true, checkedAt: 3000 },
        group: { joined: true, verified: true, checkedAt: 3000 }
      }
    })
  });
  await sandbox.fetchReferralVerificationStatus(true);
  assert.equal(sandbox.referralVerificationState.verified, false, 'older checkedAt response must be ignored');

  // Simultaneous double-click sends only 1 network request
  let netCalls = 0;
  mockFetchImpl = async () => {
    netCalls++;
    await new Promise((r) => setTimeout(r, 25));
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        verified: true,
        referralVerification: {
          hasReferrer: true,
          verified: true,
          reverificationRequired: false,
          liveChecked: true,
          liveCheckOk: true,
          channel: { joined: true, verified: true, checkedAt: 6000 },
          group: { joined: true, verified: true, checkedAt: 6000 }
        }
      })
    };
  };
  await Promise.all([
    sandbox.verifyReferralMembership({ source: 'profile' }),
    sandbox.verifyReferralMembership({ source: 'profile' })
  ]);
  assert.equal(netCalls, 1, 'duplicate simultaneous Re-check clicks must send exactly 1 request');
});

test('Milestones & Policies 8-10: $1/$2/$4 rewards, legacy $3 preserved, API reflects $4, commission/withdrawal/parity unchanged', async () => {
  // Exact milestone amounts
  const byId = Object.fromEntries(REFERRAL_MILESTONE_TASKS.map((t) => [t.id, t]));
  assert.equal(byId.task_ref_50.reward, 1.00);
  assert.equal(byId.task_ref_100.reward, 2.00);
  assert.equal(byId.task_ref_200.reward, 4.00);

  // Legacy already-credited $3.00 task_ref_200 entry stays $3.00 (never inflated retroactively)
  const legacyUser = makeUser('910001', {
    claimedTasks: ['task_ref_200'],
    tasks: { task_ref_200: { verified: true, claimed: true, reward: 3.00 } },
    rewardHistory: [
      { id: 'TASK_MILE:task_ref_200:910001', type: 'task_milestone', taskId: 'task_ref_200', amount: 3.00, status: 'completed' }
    ]
  });
  const legacyAcct = getMilestoneRewardWithdrawalAccounting(legacyUser, []);
  assert.equal(legacyAcct.earnedByTask.task_ref_200, 3.00);
  assert.equal(legacyAcct.earnedMilestoneTotal, 3.00);

  // GET /api/tasks/status overrides stale cached KV reward: 3.00 with canonical 4.00
  const kv = createMemoryKV({
    'zenivora:users:index': ['920001'],
    'zenivora:user:920001': makeUser('920001'),
    'zenivora:config:tasks': [
      { id: 'task_ref_200', title: 'Refer 200 Friends', reward: 3.00, verificationType: 'referral_milestone', requiredCount: 200, enabled: true }
    ]
  });
  const env = makeEnv(kv);
  const res = await worker.fetch(
    new Request('https://test.local/api/tasks/status?userId=920001', {
      headers: { 'X-Telegram-Init-Data': signInitData({ id: 920001, username: 'user_920001' }) }
    }),
    env,
    { waitUntil() {} }
  );
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.referralMilestones.task_ref_200.reward, 4.00);
  assert.equal(json.referralMilestones.task_ref_50.reward, 1.00);
  assert.equal(json.referralMilestones.task_ref_100.reward, 2.00);

  // Existing policies preserved
  assert.deepEqual(DEFAULT_REFERRAL_RATES, { level1: 10, level2: 5, level3: 3, level4: 2, level5: 1 });
  assert.equal(FREE_LIFETIME_WITHDRAWAL_LIMIT, 0);

  // server.js persists parent mirror on else-branch revocation
  const srvSrc = fs.readFileSync('server.js', 'utf8');
  assert.match(srvSrc, /if \(outcome\?\.reverificationRequired && referrerId && referrerState\)/);

  // worker.js and _worker.js byte-for-byte identical
  assert.ok(fs.readFileSync('worker.js').equals(fs.readFileSync('_worker.js')));
});
