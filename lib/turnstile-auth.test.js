import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import worker from '../worker.js';
import {
  CAPTCHA_SESSION_HEADER,
  createEmptySecurityStore,
  createCaptchaSession,
  verifyCaptchaSession,
  verifyTurnstileServerSide,
  CLOUDFLARE_TURNSTILE_TEST_KEYS,
  isPreviewHostname,
  isKnownTurnstileTestSiteKey,
  isKnownTurnstileTestSecretKey
} from './security.js';
import { authorizeReferralCaller } from './referrals.js';

const TEST_BOT_TOKEN = '123456789:TEST_BOT_TOKEN_ONLY_FOR_UNIT_TESTS';
const TEST_TS_SITE_KEY = '0x4AAAAAAGxS__8eFD3_1xEE';
const TEST_TS_SECRET = '0x4AAAAAAATestSecretKeyForUnitTestsOnly';

function createMemoryKV(seed = {}) {
  const store = new Map(Object.entries(seed).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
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
      const keys = Array.from(store.keys()).filter(k => k.startsWith(prefix)).map(name => ({ name }));
      return { keys, list_complete: true, cursor: '' };
    }
  };
}

function buildSignedTelegramInitData(userObj, botToken = TEST_BOT_TOKEN, authDateSec = Math.floor(Date.now() / 1000)) {
  const pairs = [
    ['auth_date', String(authDateSec)],
    ['user', JSON.stringify(userObj)]
  ];
  pairs.sort((a, b) => a[0].localeCompare(b[0]));
  const dataCheckString = pairs.map(([k, v]) => `${k}=${v}`).join('\n');
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const hash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
  const params = new URLSearchParams();
  for (const [k, v] of pairs) params.set(k, v);
  params.set('hash', hash);
  return params.toString();
}

function makeUser(id, overrides = {}) {
  return {
    userId: String(id),
    username: `user_${id}`,
    firstName: `User ${id}`,
    status: 'active',
    balance: 2.50,
    lockedBalance: 0,
    reservedBalance: 0,
    totalEarned: 2.50,
    miningEarnings: 0,
    miningPower: 0,
    referralEarnings: 0,
    totalReferrals: 0,
    createdAt: Date.now() - 10000,
    referralData: { referredBy: null, referrals: [] },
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
    ...overrides
  };
}

async function callWorker(env, method, path, { body = null, headers = {} } = {}) {
  const url = `https://zenivora.test${path}`;
  const reqHeaders = { 'content-type': 'application/json', ...headers };
  const init = { method, headers: reqHeaders };
  if (body !== null) init.body = JSON.stringify(body);
  const res = await worker.fetch(new Request(url, init), env, { waitUntil() {} });
  const json = await res.json().catch(() => null);
  return { status: res.status, json, headers: res.headers };
}

function makeFullEnv(kv, overrides = {}) {
  return {
    ZENIVORA_KV: kv,
    TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN,
    TURNSTILE_SITE_KEY: TEST_TS_SITE_KEY,
    TURNSTILE_SECRET_KEY: TEST_TS_SECRET,
    APP_URL: 'https://zenithearn.github.io/zenith-dashboard/',
    ...overrides
  };
}

async function withMockedFetch(handler, fn) {
  const orig = globalThis.fetch;
  globalThis.fetch = handler;
  try {
    return await fn();
  } finally {
    globalThis.fetch = orig;
  }
}

function makeTgHeaders(userId, extra = {}) {
  const initData = buildSignedTelegramInitData({ id: Number(userId), first_name: `User ${userId}`, username: `u${userId}` });
  return {
    'X-Telegram-Init-Data': initData,
    'X-Zenivora-User-Id': String(userId),
    ...extra
  };
}

test('worker.js and _worker.js remain byte-for-byte identical', () => {
  const w1 = fs.readFileSync(new URL('../worker.js', import.meta.url));
  const w2 = fs.readFileSync(new URL('../_worker.js', import.meta.url));
  assert.equal(w1.equals(w2), true);
});

test('frontend removes referral card from Farm dashboard and includes compact Turnstile gate modal', () => {
  const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.equal(html.includes('id="farmReferralVerifySlot"'), false);
  assert.equal(html.includes('id="friendsReferralVerifySlot"'), true);
  assert.equal(html.includes('id="zenivoraTurnstileGate"'), true);
  assert.equal(html.includes('Confirm that you are not a robot'), true);
  assert.equal(html.includes('https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'), true);
  assert.equal(html.includes('TURNSTILE_SECRET_KEY'), false);
});

test('Turnstile 1-4: /api/app/config exposes only public key, never secret; missing/invalid/failed tokens rejected', async () => {
  const kv = createMemoryKV({ 'zenivora:user:7101': makeUser('7101') });
  const env = makeFullEnv(kv);

  const cfgRes = await callWorker(env, 'GET', '/api/app/config');
  assert.equal(cfgRes.status, 200);
  assert.equal(cfgRes.json.turnstile.enabled, true);
  assert.equal(cfgRes.json.turnstile.siteKey, TEST_TS_SITE_KEY);
  assert.equal(JSON.stringify(cfgRes.json).includes(TEST_TS_SECRET), false);
  assert.equal('secretKey' in cfgRes.json.turnstile, false);
  assert.ok(cfgRes.json.turnstile.sessionTtlSec >= 300);

  // Missing token -> 400
  const missing = await callWorker(env, 'POST', '/api/captcha/verify', {
    headers: makeTgHeaders('7101'),
    body: { userId: '7101', turnstileToken: '' }
  });
  assert.equal(missing.status, 400);
  assert.equal(missing.json.error, 'CAPTCHA_REQUIRED');

  // Malformed token -> 400
  const malformed = await callWorker(env, 'POST', '/api/captcha/verify', {
    headers: makeTgHeaders('7101'),
    body: { userId: '7101', turnstileToken: 'bad token with spaces' }
  });
  assert.equal(malformed.status, 400);
  assert.equal(malformed.json.error, 'INVALID_CAPTCHA_TOKEN');

  // Siteverify returns success: false -> 403
  await withMockedFetch(async () => ({
    ok: true,
    json: async () => ({ success: false, 'error-codes': ['invalid-input-response'] })
  }), async () => {
    const failed = await callWorker(env, 'POST', '/api/captcha/verify', {
      headers: makeTgHeaders('7101'),
      body: { userId: '7101', turnstileToken: 'invalid-token-123456' }
    });
    assert.equal(failed.status, 403);
    assert.equal(failed.json.error, 'CAPTCHA_FAILED');
    assert.equal(failed.json.captchaSessionToken, undefined);
  });
});

test('Turnstile 5-10: expired, replayed, hostname/action mismatch (incl. missing fields), HTTP 500, and missing secret rejected', async () => {
  const now = 1790000000000;
  const store = createEmptySecurityStore();

  // Missing secret -> 503
  const noSec = await verifyTurnstileServerSide({ token: 'tok-123', secretKey: '', replayStore: store.usedTokens, nowMs: now });
  assert.equal(noSec.statusCode, 503);
  assert.equal(noSec.error, 'CAPTCHA_NOT_CONFIGURED');

  // Expired -> 403
  const exp = await verifyTurnstileServerSide({
    token: 'tok-exp-123',
    secretKey: TEST_TS_SECRET,
    replayStore: store.usedTokens,
    nowMs: now,
    fetchFn: async () => ({ ok: true, json: async () => ({ success: false, 'error-codes': ['timeout-or-duplicate'] }) })
  });
  assert.equal(exp.statusCode, 403);
  assert.equal(exp.error, 'CAPTCHA_EXPIRED');

  // Non-OK HTTP from Cloudflare -> 502
  const httpErr = await verifyTurnstileServerSide({
    token: 'tok-500-123',
    secretKey: TEST_TS_SECRET,
    replayStore: store.usedTokens,
    nowMs: now,
    fetchFn: async () => ({ ok: false, status: 500, json: async () => ({}) })
  });
  assert.equal(httpErr.statusCode, 502);
  assert.equal(httpErr.error, 'CAPTCHA_SERVICE_ERROR');

  // Hostname mismatch & missing hostname when expectedHostname set -> 403
  const hostMismatch = await verifyTurnstileServerSide({
    token: 'tok-host-1',
    secretKey: TEST_TS_SECRET,
    expectedHostname: 'zenithearn.github.io',
    replayStore: store.usedTokens,
    nowMs: now,
    fetchFn: async () => ({ ok: true, json: async () => ({ success: true, hostname: 'evil.example' }) })
  });
  assert.equal(hostMismatch.error, 'CAPTCHA_HOSTNAME_MISMATCH');

  const hostMissing = await verifyTurnstileServerSide({
    token: 'tok-host-2',
    secretKey: TEST_TS_SECRET,
    expectedHostname: 'zenithearn.github.io',
    replayStore: store.usedTokens,
    nowMs: now,
    fetchFn: async () => ({ ok: true, json: async () => ({ success: true }) })
  });
  assert.equal(hostMissing.error, 'CAPTCHA_HOSTNAME_MISMATCH');

  // Action mismatch & missing action when expectedAction set -> 403
  const actionMismatch = await verifyTurnstileServerSide({
    token: 'tok-act-1',
    secretKey: TEST_TS_SECRET,
    expectedAction: 'zenivora_access',
    replayStore: store.usedTokens,
    nowMs: now,
    fetchFn: async () => ({ ok: true, json: async () => ({ success: true, hostname: 'zenithearn.github.io', action: 'other_action' }) })
  });
  assert.equal(actionMismatch.error, 'CAPTCHA_ACTION_MISMATCH');

  const actionMissing = await verifyTurnstileServerSide({
    token: 'tok-act-2',
    secretKey: TEST_TS_SECRET,
    expectedAction: 'zenivora_access',
    replayStore: store.usedTokens,
    nowMs: now,
    fetchFn: async () => ({ ok: true, json: async () => ({ success: true, hostname: 'zenithearn.github.io' }) })
  });
  assert.equal(actionMissing.error, 'CAPTCHA_ACTION_MISMATCH');

  // Replay protection
  const ok1 = await verifyTurnstileServerSide({
    token: 'tok-once-only-999',
    secretKey: TEST_TS_SECRET,
    expectedHostname: 'zenithearn.github.io',
    expectedAction: 'zenivora_access',
    userId: '7101',
    replayStore: store.usedTokens,
    nowMs: now,
    fetchFn: async () => ({ ok: true, json: async () => ({ success: true, hostname: 'zenithearn.github.io', action: 'zenivora_access' }) })
  });
  assert.equal(ok1.ok, true);

  let secondFetch = false;
  const replay = await verifyTurnstileServerSide({
    token: 'tok-once-only-999',
    secretKey: TEST_TS_SECRET,
    replayStore: store.usedTokens,
    nowMs: now + 1000,
    fetchFn: async () => { secondFetch = true; return { ok: true, json: async () => ({ success: true }) }; }
  });
  assert.equal(replay.statusCode, 409);
  assert.equal(replay.error, 'CAPTCHA_TOKEN_REUSED');
  assert.equal(secondFetch, false);
});

test('Turnstile 11-14: session issuance, protected API gating, cross-user rejection, expiry, and exempt routes', async () => {
  const kv = createMemoryKV({
    'zenivora:user:7201': makeUser('7201'),
    'zenivora:user:7202': makeUser('7202')
  });
  const env = makeFullEnv(kv, {
    TURNSTILE_EXPECTED_HOSTNAME: 'zenithearn.github.io',
    TURNSTILE_EXPECTED_ACTION: 'zenivora_access'
  });

  // Unauthenticated request (missing Telegram initData) -> 401
  const noTg = await callWorker(env, 'GET', '/api/tasks/status?userId=7201');
  assert.equal(noTg.status, 401);
  assert.equal(noTg.json.error, 'TELEGRAM_VERIFICATION_REQUIRED');

  // Non-claim user routes succeed with valid Telegram initData even WITHOUT a CAPTCHA session
  for (const path of [
    '/api/tasks/status?userId=7201',
    '/api/mining/free/status?userId=7201',
    '/api/withdrawals?userId=7201',
    '/api/deposits?userId=7201',
    '/api/referrals/dashboard?userId=7201'
  ]) {
    const allowed = await callWorker(env, 'GET', path, { headers: makeTgHeaders('7201') });
    assert.equal(allowed.status, 200, `Expected 200 on non-claim route ${path}`);
  }

  // Daily Mining Claim routes strictly require CAPTCHA session -> 403 CAPTCHA_REQUIRED
  for (const claimPath of [
    '/api/mining/claim',
    '/api/mining/free/claim',
    '/api/mining/deposit/claim'
  ]) {
    const blocked = await callWorker(env, 'POST', claimPath, {
      headers: makeTgHeaders('7201'),
      body: { userId: '7201' }
    });
    assert.equal(blocked.status, 403, `Expected 403 on ${claimPath}`);
    assert.equal(blocked.json.error, 'CAPTCHA_REQUIRED');
  }

  // Public exempt route still reachable
  const actRes = await callWorker(env, 'GET', '/api/gifts/activity?limit=5');
  assert.equal(actRes.status, 200);

  // Verify real Turnstile challenge for user 7201 -> returns opaque session token (only hash stored in KV!)
  let sessionToken7201 = '';
  await withMockedFetch(async (url, opts) => {
    assert.equal(url, 'https://challenges.cloudflare.com/turnstile/v0/siteverify');
    assert.equal(opts.method, 'POST');
    return {
      ok: true,
      json: async () => ({ success: true, hostname: 'zenithearn.github.io', action: 'zenivora_access' })
    };
  }, async () => {
    const ver = await callWorker(env, 'POST', '/api/captcha/verify', {
      headers: makeTgHeaders('7201'),
      body: { userId: '7201', turnstileToken: 'real-valid-token-user-7201' }
    });
    assert.equal(ver.status, 200);
    assert.equal(ver.json.ok, true);
    assert.equal(ver.json.captchaVerified, true);
    assert.match(ver.json.captchaSessionToken, /^zvcs_[a-f0-9]{64}$/);
    sessionToken7201 = ver.json.captchaSessionToken;
  });

  // Plaintext session token MUST NOT appear in KV store
  const rawSecStore = await kv.get('zenivora:security:state');
  assert.equal(rawSecStore.includes(sessionToken7201), false);

  // Status check confirms valid session for 7201
  const statusOk = await callWorker(env, 'GET', '/api/captcha/status?userId=7201', {
    headers: makeTgHeaders('7201', { [CAPTCHA_SESSION_HEADER]: sessionToken7201 })
  });
  assert.equal(statusOk.status, 200);
  assert.equal(statusOk.json.verified, true);

  // Protected endpoints NOW succeed for 7201 with valid session token
  const tasksOk = await callWorker(env, 'GET', '/api/tasks/status?userId=7201', {
    headers: makeTgHeaders('7201', { [CAPTCHA_SESSION_HEADER]: sessionToken7201 })
  });
  assert.equal(tasksOk.status, 200);
  assert.equal(tasksOk.json.ok, true);

  // Cross-user reuse on Daily Claim: user 7202 tries to use user 7201's session token -> 403 CAPTCHA_SESSION_USER_MISMATCH
  const crossUser = await callWorker(env, 'POST', '/api/mining/claim', {
    headers: makeTgHeaders('7202', { [CAPTCHA_SESSION_HEADER]: sessionToken7201 }),
    body: { userId: '7202' }
  });
  assert.equal(crossUser.status, 403);
  assert.equal(crossUser.json.error, 'CAPTCHA_SESSION_USER_MISMATCH');

  // Forged session token on Daily Claim -> 403 CAPTCHA_SESSION_INVALID
  const forged = await callWorker(env, 'POST', '/api/mining/claim', {
    headers: makeTgHeaders('7201', { [CAPTCHA_SESSION_HEADER]: 'zvcs_' + 'a'.repeat(64) }),
    body: { userId: '7201' }
  });
  assert.equal(forged.status, 403);
  assert.equal(forged.json.error, 'CAPTCHA_SESSION_INVALID');

  // Expired session unit test
  const memStore = createEmptySecurityStore();
  const created = createCaptchaSession({ userId: '7201', secStore: memStore, nowMs: 1000, ttlMs: 60000 });
  assert.equal(verifyCaptchaSession({ sessionToken: created.sessionToken, userId: '7201', secStore: memStore, nowMs: 30000 }).ok, true);
  const expired = verifyCaptchaSession({ sessionToken: created.sessionToken, userId: '7201', secStore: memStore, nowMs: 62000 });
  assert.equal(expired.ok, false);
  assert.equal(expired.error, 'CAPTCHA_SESSION_EXPIRED');
});

test('Referral Verification 1-11: end-to-end getChatMember enforcement for @ZenivoraUpdate & @ZenivoraCommunity', async () => {
  const runScenario = async ({ chRes, grRes, extraBody = {} }) => {
    const referrer = makeUser('8101');
    const referred = makeUser('8102', {
      referralData: { referredBy: '8101', referredAt: Date.now() - 5000, verified: false, status: 'pending' },
      security: { captchaVerified: true, captchaVerifiedAt: Date.now() }
    });
    const kv = createMemoryKV({ 'zenivora:user:8101': referrer, 'zenivora:user:8102': referred });
    const env = makeFullEnv(kv);

    let result;
    await withMockedFetch(async (url) => {
      if (url.includes('turnstile/v0/siteverify')) return { ok: true, json: async () => ({ success: true }) };
      if (url.includes('getChatMember')) {
        const isChannel = decodeURIComponent(url).includes('@ZenivoraUpdate');
        return { ok: true, status: 200, json: async () => (isChannel ? chRes : grRes) };
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    }, async () => {
      const cap = await callWorker(env, 'POST', '/api/captcha/verify', {
        headers: makeTgHeaders('8102'),
        body: { userId: '8102', turnstileToken: 'tok-ref-test-valid' }
      });
      assert.equal(cap.status, 200);
      const token = cap.json.captchaSessionToken;
      const ver = await callWorker(env, 'POST', '/api/referrals/verify-membership', {
        headers: makeTgHeaders('8102', { [CAPTCHA_SESSION_HEADER]: token }),
        body: { userId: '8102', ...extraBody }
      });
      const ver2 = await callWorker(env, 'POST', '/api/referrals/verify-membership', {
        headers: makeTgHeaders('8102', { [CAPTCHA_SESSION_HEADER]: token }),
        body: { userId: '8102', ...extraBody }
      });
      result = {
        ver,
        ver2,
        refAfter: await kv.get('zenivora:user:8101', 'json'),
        refAfter2: await kv.get('zenivora:user:8101', 'json'),
        userAfter: await kv.get('zenivora:user:8102', 'json')
      };
    });
    return result;
  };

  // Check exact delta packs for referrer (new user state gets 1 welcome pack automatically on first load, so +1 referral = 2 total, repeat = +0)
  const bothMember = await runScenario({
    chRes: { ok: true, result: { status: 'member' } },
    grRes: { ok: true, result: { status: 'member' } }
  });
  assert.equal(bothMember.ver.json.verified, true);
  assert.equal(bothMember.ver.json.packsAwarded, 1);
  assert.equal(bothMember.ver2.json.packsAwarded, 0);
  assert.equal(bothMember.refAfter2.giftPacksAvailable, 2);

  // 2. creator + administrator -> accepted
  const creatorAdmin = await runScenario({
    chRes: { ok: true, result: { status: 'creator' } },
    grRes: { ok: true, result: { status: 'administrator' } }
  });
  assert.equal(creatorAdmin.ver.json.verified, true);

  // 3. restricted with is_member: true -> accepted
  const restrictedMember = await runScenario({
    chRes: { ok: true, result: { status: 'restricted', is_member: true } },
    grRes: { ok: true, result: { status: 'member' } }
  });
  assert.equal(restrictedMember.ver.json.verified, true);

  // 4. restricted with is_member: false -> rejected (0 packs awarded)
  const restrictedNonMember = await runScenario({
    chRes: { ok: true, result: { status: 'restricted', is_member: false } },
    grRes: { ok: true, result: { status: 'member' } }
  });
  assert.equal(restrictedNonMember.ver.json.verified, false);
  assert.equal(restrictedNonMember.ver.json.packsAwarded, 0);

  // 5. left / kicked -> rejected (0 packs awarded)
  const leftUser = await runScenario({
    chRes: { ok: true, result: { status: 'left' } },
    grRes: { ok: true, result: { status: 'kicked' } }
  });
  assert.equal(leftUser.ver.json.verified, false);
  assert.equal(leftUser.ver.json.packsAwarded, 0);

  // 6. Only channel joined -> stays pending (0 packs awarded)
  const onlyChannel = await runScenario({
    chRes: { ok: true, result: { status: 'member' } },
    grRes: { ok: true, result: { status: 'left' } }
  });
  assert.equal(onlyChannel.ver.json.verified, false);
  assert.equal(onlyChannel.ver.json.packsAwarded, 0);

  // 7. Only group joined -> stays pending (0 packs awarded)
  const onlyGroup = await runScenario({
    chRes: { ok: true, result: { status: 'left' } },
    grRes: { ok: true, result: { status: 'member' } }
  });
  assert.equal(onlyGroup.ver.json.verified, false);
  assert.equal(onlyGroup.ver.json.packsAwarded, 0);

  // 8. Bot permission error surfaced clearly
  const permErr = await runScenario({
    chRes: { ok: false, description: 'Bad Request: member list is inaccessible; need administrator rights' },
    grRes: { ok: true, result: { status: 'member' } }
  });
  assert.equal(permErr.ver.json.verified, false);
  assert.equal(permErr.ver.json.error, 'BOT_PERMISSION_ERROR');

  // 9. Fake frontend status flags completely ignored
  const spoofed = await runScenario({
    chRes: { ok: true, result: { status: 'left' } },
    grRes: { ok: true, result: { status: 'left' } },
    extraBody: { joined: true, verified: true, channelVerified: true, groupVerified: true, status: 'verified' }
  });
  assert.equal(spoofed.ver.json.verified, false);
  assert.equal(spoofed.ver.json.packsAwarded, 0);
});

test('Audit regression: queryUserId vs body.userId mismatch is rejected with 403 FORBIDDEN_CROSS_USER_ACCESS', async () => {
  const kv = createMemoryKV({
    'zenivora:user:7201': makeUser('7201', { balance: 10 }),
    'zenivora:user:7202': makeUser('7202', { balance: 25 })
  });
  const env = makeFullEnv(kv);

  await withMockedFetch(async (url) => {
    if (String(url).includes('siteverify')) {
      return new Response(JSON.stringify({ success: true, hostname: 'zenithearn.github.io' }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }, async () => {
    const cap = await callWorker(env, 'POST', '/api/captcha/verify', {
      headers: makeTgHeaders('7201'),
      body: { userId: '7201', turnstileToken: 'tok-mismatch-test-7201' }
    });
    assert.equal(cap.status, 200);
    const token = cap.json.captchaSessionToken;

    const spoofWithdraw = await callWorker(env, 'POST', '/api/withdrawals/request?userId=7201', {
      headers: makeTgHeaders('7201', { [CAPTCHA_SESSION_HEADER]: token }),
      body: {
        userId: '7202',
        amount: 1,
        wallet: '0x0000000000000000000000000000000000000001'
      }
    });
    assert.equal(spoofWithdraw.status, 403);
    assert.equal(spoofWithdraw.json.error, 'FORBIDDEN_CROSS_USER_ACCESS');

    const victimAfter = await kv.get('zenivora:user:7202', 'json');
    assert.equal(victimAfter.balance, 25);
    assert.equal(victimAfter.withdrawals.length, 0);
  });

  // Also verify authorizeReferralCaller rejects query/body mismatch when botConfigured is false
  const localMismatch = authorizeReferralCaller({
    botConfigured: false,
    initData: '',
    botToken: '',
    queryUserId: '7201',
    bodyUserId: '7202',
    headerUserId: '7201'
  });
  assert.equal(localMismatch.ok, false);
  assert.equal(localMismatch.statusCode, 403);
  assert.equal(localMismatch.error, 'FORBIDDEN_CROSS_USER_ACCESS');
});

test('Audit regression: Telegram auth is enforced when TELEGRAM_BOT_TOKEN is set without TURNSTILE_SECRET_KEY', async () => {
  const kv = createMemoryKV({
    'zenivora:user:7301': makeUser('7301', { balance: 10 })
  });
  const env = makeFullEnv(kv, {
    TURNSTILE_SECRET_KEY: '',
    TURNSTILE_SITE_KEY: ''
  });

  // Unauthenticated calls must be rejected with 401
  const r1 = await callWorker(env, 'GET', '/api/tasks/status?userId=7301');
  assert.equal(r1.status, 401);
  assert.equal(r1.json.error, 'TELEGRAM_VERIFICATION_REQUIRED');

  const r2 = await callWorker(env, 'GET', '/api/withdrawals?userId=7301');
  assert.equal(r2.status, 401);
  assert.equal(r2.json.error, 'TELEGRAM_VERIFICATION_REQUIRED');

  const r3 = await callWorker(env, 'POST', '/api/withdrawals/request', {
    body: {
      userId: '7301',
      amount: 1,
      wallet: '0x0000000000000000000000000000000000000001'
    }
  });
  assert.equal(r3.status, 401);
  assert.equal(r3.json.error, 'TELEGRAM_VERIFICATION_REQUIRED');

  // Valid Telegram initData succeeds without CAPTCHA header when Turnstile secret is not configured
  const okRes = await callWorker(env, 'GET', '/api/tasks/status?userId=7301', {
    headers: makeTgHeaders('7301')
  });
  assert.equal(okRes.status, 200);
});

test('Audit regression: server.js exempt path check normalizes case', () => {
  const serverSrc = fs.readFileSync('server.js', 'utf8');
  assert.match(serverSrc, /function isCaptchaExemptApiPath\(reqPath\)\s*\{\s*const pathname = String\(reqPath \|\| ''\)\.toLowerCase\(\)/);
});

test('Turnstile diagnostics: preview/production helpers, invalid-secret, and test-key rejection', async () => {
  // Preview hostname detection
  assert.equal(isPreviewHostname('localhost'), true);
  assert.equal(isPreviewHostname('127.0.0.1:3000'), true);
  assert.equal(isPreviewHostname('ais-dev-ej2vssrtmlmxuotllnbgo2-831138237031.asia-east1.run.app'), true);
  assert.equal(isPreviewHostname('ais-pre-ej2vssrtmlmxuotllnbgo2-831138237031.asia-east1.run.app'), true);
  assert.equal(isPreviewHostname('zenithearn.github.io'), false);
  assert.equal(isPreviewHostname('zenith-backend.hamidalipq.workers.dev'), false);

  // Official test key detection
  assert.equal(isKnownTurnstileTestSiteKey(CLOUDFLARE_TURNSTILE_TEST_KEYS.ALWAYS_PASS_SITE_KEY), true);
  assert.equal(isKnownTurnstileTestSiteKey('0x4AAAAAAGxS__8eFD3_1xEE'), false);
  assert.equal(isKnownTurnstileTestSecretKey(CLOUDFLARE_TURNSTILE_TEST_KEYS.ALWAYS_PASS_SECRET), true);
  assert.equal(isKnownTurnstileTestSecretKey(TEST_TS_SECRET), false);

  // invalid-input-secret from Siteverify maps to 503 CAPTCHA_NOT_CONFIGURED (never leaks secret)
  const badSecretRes = await verifyTurnstileServerSide({
    token: 'tok-invalid-secret-test',
    secretKey: TEST_TS_SECRET,
    fetchFn: async () => new Response(JSON.stringify({ success: false, 'error-codes': ['invalid-input-secret'] }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })
  });
  assert.equal(badSecretRes.ok, false);
  assert.equal(badSecretRes.statusCode, 503);
  assert.equal(badSecretRes.error, 'CAPTCHA_NOT_CONFIGURED');
  assert.equal(JSON.stringify(badSecretRes).includes(TEST_TS_SECRET), false);

  // Test-key result rejected in production strict mode, allowed in explicit dev mode
  const testResultFetch = async () => new Response(JSON.stringify({
    success: true,
    hostname: 'example.com',
    metadata: { result_with_testing_key: true }
  }), { status: 200, headers: { 'content-type': 'application/json' } });

  const prodRejected = await verifyTurnstileServerSide({
    token: 'tok-test-key-prod',
    secretKey: TEST_TS_SECRET,
    rejectTestKeyResult: true,
    fetchFn: testResultFetch
  });
  assert.equal(prodRejected.ok, false);
  assert.equal(prodRejected.statusCode, 403);
  assert.equal(prodRejected.error, 'CAPTCHA_TEST_KEY_REJECTED');

  const devAllowed = await verifyTurnstileServerSide({
    token: 'tok-test-key-dev',
    secretKey: CLOUDFLARE_TURNSTILE_TEST_KEYS.ALWAYS_PASS_SECRET,
    rejectTestKeyResult: false,
    fetchFn: testResultFetch
  });
  assert.equal(devAllowed.ok, true);
  assert.equal(devAllowed.isTestKeyResult, true);

  // Worker /api/app/config exposes non-secret Turnstile diagnostics and rejects test-key result when configured with prod secret
  const kv = createMemoryKV({ 'zenivora:user:7401': makeUser('7401') });
  const env = makeFullEnv(kv);
  const cfg = await callWorker(env, 'GET', '/api/app/config');
  assert.equal(cfg.status, 200);
  assert.equal(cfg.json.turnstile.environment, 'production');
  assert.equal(cfg.json.turnstile.isTestKey, false);
  assert.equal(cfg.json.turnstile.keySource, 'env');
  assert.equal(JSON.stringify(cfg.json).includes(TEST_TS_SECRET), false);

  await withMockedFetch(async (url) => {
    if (String(url).includes('siteverify')) {
      return new Response(JSON.stringify({
        success: true,
        hostname: 'example.com',
        metadata: { result_with_testing_key: true }
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }, async () => {
    const res = await callWorker(env, 'POST', '/api/captcha/verify', {
      headers: makeTgHeaders('7401'),
      body: { userId: '7401', turnstileToken: 'tok-prod-reject-test-key' }
    });
    assert.equal(res.status, 403);
    assert.equal(res.json.error, 'CAPTCHA_TEST_KEY_REJECTED');
  });
});

test('Turnstile frontend: single-load script, retry recreation, error classification, and relative API auth', () => {
  const html = fs.readFileSync('index.html', 'utf8');

  // Relative /api/... auth header guard works when API_BASE is empty (AI Studio Preview / localhost)
  assert.match(html, /else if \(s\.startsWith\("\/api\/"\)\)/);
  assert.match(html, /return pathPart\.toLowerCase\(\)\.replace\(\/\\\/\$\/, ""\)/);

  // Script loader tracks load state, removes failed tags, and times out cleanly
  assert.match(html, /dataset\.zvLoadState = "loading"/);
  assert.match(html, /dataset\.zvLoadState = "error"/);
  assert.match(html, /SCRIPT_TIMEOUT/);
  assert.match(html, /SCRIPT_LOAD_ERROR/);
  assert.match(html, /https:\/\/challenges\.cloudflare\.com\/turnstile\/v0\/api\.js\?render=explicit/);

  // Duplicate widget render guard and error-callback code classification
  assert.match(html, /zenivoraTurnstileGateRenderSeq/);
  assert.match(html, /"error-callback": \(errorCode\) =>/);
  assert.match(html, /describeTurnstileError\(errorCode/);
  assert.match(html, /110200/);
  assert.match(html, /110100/);
  assert.match(html, /200100/);
  assert.match(html, /200500/);
  assert.match(html, /activeKeyInfo/);
  assert.match(html, /zenivoraTurnstileGateRetryLocked/);
  assert.match(html, /retryBtn\.disabled = true/);
  // Never embeds any secret key string
  assert.equal(/TURNSTILE_SECRET_KEY/.test(html), false);
});

test('Turnstile server.js: preview dev-override stays scoped to preview hosts', () => {
  const serverSrc = fs.readFileSync('server.js', 'utf8');
  assert.match(serverSrc, /if \(isPreviewHost && devSiteKey && devSecretKey\)/);
  assert.match(serverSrc, /rejectTestKeyResult:\s*!tsCfg\.isTestKey && tsCfg\.environment === 'production'/);
  assert.match(serverSrc, /TURNSTILE_DEV_EXPECTED_HOSTNAME/);
  assert.match(serverSrc, /environment:\s*ts\.environment/);
  assert.match(serverSrc, /activeHostname:\s*ts\.hostname \|\| null/);
  assert.match(serverSrc, /setNoStoreHeaders\(res\)/);
  assert.match(serverSrc, /expectedHost = \[\.\.\.expectedHost, 'example\.com'\]/);
});

test('Turnstile cache & preview isolation: no-store headers, activeHostname, and no prod fallback on preview hosts', async () => {
  const kv = createMemoryKV({ 'zenivora:user:7501': makeUser('7501') });
  const env = makeFullEnv(kv);
  const cfg = await callWorker(env, 'GET', '/api/app/config');
  assert.equal(cfg.status, 200);
  assert.match(String(cfg.headers.get('cache-control') || ''), /no-store/i);
  assert.equal(cfg.json.turnstile.activeHostname, 'zenivora.test');

  const html = fs.readFileSync('index.html', 'utf8');
  assert.match(html, /function isPreviewBrowserHost\(/);
  assert.match(html, /turnstile:\s*\{\s*enabled:\s*false,\s*siteKey:\s*"",\s*mode:\s*"managed",\s*loadedFromServer:\s*false\s*\}/);
  assert.match(html, /onPreviewHost \? "" : PUBLIC_TURNSTILE_SITE_KEY/);
  assert.match(html, /localStorage\.zenivora_api_base is overriding preview backend/);
  assert.match(html, /const cfgRes = await fetchPublicAppConfig\(\);/);
});

test('Telegram initData enforcement: /api/captcha/status and /api/captcha/verify reject missing, forged, and expired initData even with valid Turnstile token', async () => {
  const kv = createMemoryKV({ 'zenivora:user:7601': makeUser('7601') });
  const env = makeFullEnv(kv);

  const staleInitData = buildSignedTelegramInitData(
    { id: 7601, first_name: 'User 7601' },
    TEST_BOT_TOKEN,
    Math.floor(Date.now() / 1000) - 90000
  );
  const wrongSecretInitData = buildSignedTelegramInitData(
    { id: 7601, first_name: 'User 7601' },
    '999999999:WRONG_BOT_TOKEN_FOR_TEST'
  );

  // GET /api/captcha/status
  for (const headers of [
    {},
    { 'X-Telegram-Init-Data': staleInitData },
    { 'X-Telegram-Init-Data': wrongSecretInitData }
  ]) {
    const r = await callWorker(env, 'GET', '/api/captcha/status?userId=7601', { headers });
    assert.equal(r.status, 401);
    assert.equal(r.json.error, 'TELEGRAM_VERIFICATION_REQUIRED');
  }

  // POST /api/captcha/verify (even with valid Turnstile token)
  await withMockedFetch(async (url) => {
    if (String(url).includes('siteverify')) {
      return new Response(JSON.stringify({ success: true, hostname: 'zenithearn.github.io' }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }, async () => {
    for (const headers of [
      {},
      { 'X-Telegram-Init-Data': staleInitData },
      { 'X-Telegram-Init-Data': wrongSecretInitData }
    ]) {
      const r = await callWorker(env, 'POST', '/api/captcha/verify', {
        headers,
        body: { userId: '7601', turnstileToken: 'tok-valid-but-no-tg-auth' }
      });
      assert.equal(r.status, 401);
      assert.equal(r.json.error, 'TELEGRAM_VERIFICATION_REQUIRED');
    }

    // Valid Telegram initData + valid Turnstile token succeeds
    const okVerify = await callWorker(env, 'POST', '/api/captcha/verify', {
      headers: makeTgHeaders('7601'),
      body: { userId: '7601', turnstileToken: 'tok-valid-with-tg-auth' }
    });
    assert.equal(okVerify.status, 200);
    assert.equal(okVerify.json.captchaVerified, true);
    assert.ok(okVerify.json.captchaSessionToken);

    // GET /api/captcha/status with valid initData + session succeeds
    const okStatus = await callWorker(env, 'GET', '/api/captcha/status?userId=7601', {
      headers: makeTgHeaders('7601', { [CAPTCHA_SESSION_HEADER]: okVerify.json.captchaSessionToken })
    });
    assert.equal(okStatus.status, 200);
    assert.equal(okStatus.json.verified, true);
  });

  // Frontend automatically attaches X-Telegram-Init-Data on /api/captcha/* and protected routes
  const html = fs.readFileSync('index.html', 'utf8');
  assert.match(html, /function isTelegramAuthApiUrl\(/);
  assert.match(html, /const isAuthCaptcha = !isProtected && isTelegramAuthApiUrl\(rawUrl\);/);
  assert.match(html, /function hasGenuineTelegramInitData\(/);
  assert.match(html, /open outside Telegram so no signed Telegram session \(initData\) is available/);
});

test('Claim Now CAPTCHA gate: force-opens modal on 403, refreshes config, prevents duplicate/close races, and retries claim once after valid verification', async () => {
  const html = fs.readFileSync('index.html', 'utf8');

  // Frontend modal resilience & safe one-shot retry checks
  assert.match(html, /queuePendingCaptchaRetry\("mining_claim"/);
  assert.match(html, /forceFromBackend:\s*true/);
  assert.match(html, /forceRefreshIfDisabled:\s*forceFromBackend/);
  assert.match(html, /zenivoraTurnstileGateCloseTimer/);
  assert.match(html, /WIDGET_RENDER_ERROR/);
  assert.match(html, /action:\s*"zenivora_access"/);
  assert.match(html, /const pendingRetry = zenivoraPendingCaptchaRetry;/);
  assert.match(html, /zenivoraPendingCaptchaRetry = null;/);
  assert.match(html, /if \(!isCaptchaRetry && typeof queuePendingCaptchaRetry === "function"\)/);
  // Friends/Referral widget also guards missing site key before calling render()
  assert.match(html, /Security verification widget could not load because the Site Key is unavailable/);

  // Real Worker API end-to-end Claim Now flow
  const kv = createMemoryKV({
    'zenivora:user:7701': makeUser('7701', { balance: 0, totalEarned: 0, lastFreeMiningClaim: 0 }),
    'zenivora:user:7702': makeUser('7702', { balance: 0, totalEarned: 0, lastFreeMiningClaim: 0 })
  });
  const env = makeFullEnv(kv);

  await withMockedFetch(async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      success: true,
      hostname: 'zenivora.test',
      action: 'zenivora_access',
      challenge_ts: new Date().toISOString()
    })
  }), async () => {
    // 1. Claim Now without CAPTCHA session -> 403 CAPTCHA_REQUIRED + captchaRequired: true
    const blockedClaim = await callWorker(env, 'POST', '/api/mining/claim', {
      headers: makeTgHeaders('7701'),
      body: { userId: '7701' }
    });
    assert.equal(blockedClaim.status, 403);
    assert.equal(blockedClaim.json.captchaRequired, true);
    assert.equal(blockedClaim.json.error, 'CAPTCHA_REQUIRED');
    assert.equal(blockedClaim.json.message, 'Please complete the security check before continuing.');

    // 2. Verify Turnstile with action zenivora_access & valid Telegram initData
    const verifyRes = await callWorker(env, 'POST', '/api/captcha/verify', {
      headers: makeTgHeaders('7701'),
      body: { userId: '7701', turnstileToken: 'tok-claim-now-valid', action: 'zenivora_access', interactive: true }
    });
    assert.equal(verifyRes.status, 200);
    assert.equal(verifyRes.json.captchaVerified, true);
    const sessionToken = verifyRes.json.captchaSessionToken;
    assert.ok(sessionToken);

    // 3. Cross-user replay of 7701's session by 7702 is strictly rejected
    const crossUserClaim = await callWorker(env, 'POST', '/api/mining/claim', {
      headers: makeTgHeaders('7702', { [CAPTCHA_SESSION_HEADER]: sessionToken }),
      body: { userId: '7702' }
    });
    assert.equal(crossUserClaim.status, 403);
    assert.equal(crossUserClaim.json.error, 'CAPTCHA_SESSION_USER_MISMATCH');

    // 4. Legitimate retry of Claim Now with verified session succeeds and credits balance once
    const retryClaim = await callWorker(env, 'POST', '/api/mining/claim', {
      headers: makeTgHeaders('7701', { [CAPTCHA_SESSION_HEADER]: sessionToken }),
      body: { userId: '7701' }
    });
    assert.equal(retryClaim.status, 200);
    assert.equal(retryClaim.json.ok, true);
    assert.equal(retryClaim.json.claimed, true);
    assert.ok(retryClaim.json.reward > 0);
    assert.equal(retryClaim.json.newBalance, retryClaim.json.reward);

    // 5. Immediate repeat claim hits cooldown (never double-credits)
    const repeatClaim = await callWorker(env, 'POST', '/api/mining/claim', {
      headers: makeTgHeaders('7701', { [CAPTCHA_SESSION_HEADER]: sessionToken }),
      body: { userId: '7701' }
    });
    assert.equal(repeatClaim.json.claimed, false);
    assert.equal(repeatClaim.json.error, 'COOLDOWN_ACTIVE');
  });
});

test('Config API CORS, diagnostics, stale-config recovery, missing Site Key, and prod/preview key selection', async () => {
  const html = fs.readFileSync('index.html', 'utf8');
  const serverSrc = fs.readFileSync('server.js', 'utf8');
  const workerSrc = fs.readFileSync('worker.js', 'utf8');

  // 1. Both server.js and worker.js allow Cache-Control and Pragma in CORS preflight
  assert.match(serverSrc, /Access-Control-Allow-Headers[\s\S]{0,200}Cache-Control,\s*Pragma/);
  assert.match(workerSrc, /Access-Control-Allow-Headers[\s\S]{0,200}Cache-Control,\s*Pragma/);

  // 2. fetchPublicAppConfig uses a simple CORS GET (no Cache-Control/Pragma request headers), no-store, cache-bust, and timeout
  const fetchCfgBlock = html.match(/async function fetchPublicAppConfig\(\)\s*\{[\s\S]*?\n\}/);
  assert.ok(fetchCfgBlock, 'fetchPublicAppConfig not found');
  assert.equal(/Cache-Control|Pragma/i.test(fetchCfgBlock[0].replace(/\/\/.*$/gm, '')), false);
  assert.match(fetchCfgBlock[0], /cache:\s*"no-store"/);
  assert.match(fetchCfgBlock[0], /\/api\/app\/config\?_ts=/);
  assert.match(fetchCfgBlock[0], /AbortController/);

  // 3. Structured diagnostic error types exist and map to distinct messages
  for (const code of ['TIMEOUT', 'HTTP_ERROR', 'INVALID_JSON', 'INVALID_CONFIG', 'MISSING_SITE_KEY', 'CAPTCHA_SECRET_MISSING', 'NETWORK_ERROR']) {
    assert.match(html, new RegExp(code));
  }
  assert.match(html, /function describeConfigLoadError\(/);
  assert.match(html, /errorText:\s*describeConfigLoadError\(cfgRes\)/);

  // 4. Retry Verification fetches fresh config and recovers via renderTurnstileGateWidget without reloading
  assert.match(html, /async function retryTurnstileGate\(\)[\s\S]*?const cfgRes = await fetchPublicAppConfig\(\);[\s\S]*?if \(!cfgRes \|\| !cfgRes\.ok\)[\s\S]*?return;[\s\S]*?await renderTurnstileGateWidget\("", \{ forceRefreshIfDisabled: true \}\);/);

  // 5. Worker OPTIONS preflight & GET /api/app/config return expected public config with no secrets
  const kv = createMemoryKV({});
  const prodEnv = makeFullEnv(kv);
  const optRes = await callWorker(prodEnv, 'OPTIONS', '/api/app/config', {
    headers: {
      Origin: 'https://example.github.io',
      'Access-Control-Request-Method': 'GET',
      'Access-Control-Request-Headers': 'cache-control, pragma'
    }
  });
  assert.equal(optRes.status, 204);
  assert.match(String(optRes.headers.get('access-control-allow-headers') || ''), /Cache-Control/i);
  assert.match(String(optRes.headers.get('access-control-allow-headers') || ''), /Pragma/i);

  const cfgRes = await callWorker(prodEnv, 'GET', '/api/app/config?_ts=' + Date.now());
  assert.equal(cfgRes.status, 200);
  assert.match(String(cfgRes.headers.get('cache-control') || ''), /no-store/i);
  assert.equal(cfgRes.json.ok, true);
  assert.equal(cfgRes.json.turnstile.enabled, true);
  assert.equal(cfgRes.json.turnstile.environment, 'production');
  assert.equal(typeof cfgRes.json.turnstile.siteKey, 'string');
  assert.ok(cfgRes.json.turnstile.siteKey.length > 0);
  assert.equal('secretKey' in cfgRes.json.turnstile, false);
  assert.equal('TURNSTILE_SECRET_KEY' in cfgRes.json, false);

  // 6. Execute real fetchPublicAppConfig logic in a sandboxed VM for failure + recovery cases
  const vm = await import('node:vm');
  const descMatch = html.match(/function describeConfigLoadError\(cfgRes\)\s*\{[\s\S]*?\n\}/);
  assert.ok(descMatch, 'describeConfigLoadError not found');

  let applied = null;
  let mockFetchImpl = null;
  const ctx = {
    API_BASE: 'https://zenith-backend.hamidalipq.workers.dev',
    AbortController,
    setTimeout,
    clearTimeout,
    Date,
    fetch: (...args) => mockFetchImpl(...args),
    applyPublicAppConfig: (d) => { applied = d; }
  };
  vm.runInNewContext(`${descMatch[0]}\n${fetchCfgBlock[0]}`, ctx);

  // HTTP 503 failure
  mockFetchImpl = async () => ({ ok: false, status: 503, json: async () => ({}) });
  const rHttp = await ctx.fetchPublicAppConfig();
  assert.equal(rHttp.ok, false);
  assert.equal(rHttp.errorType, 'HTTP_ERROR');
  assert.match(ctx.describeConfigLoadError(rHttp), /HTTP 503/);

  // Invalid JSON failure
  mockFetchImpl = async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token'); } });
  const rJson = await ctx.fetchPublicAppConfig();
  assert.equal(rJson.ok, false);
  assert.equal(rJson.errorType, 'INVALID_JSON');
  assert.match(ctx.describeConfigLoadError(rJson), /valid JSON/i);

  // Invalid config (missing turnstile object)
  mockFetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) });
  const rInv = await ctx.fetchPublicAppConfig();
  assert.equal(rInv.ok, false);
  assert.equal(rInv.errorType, 'INVALID_CONFIG');
  assert.match(ctx.describeConfigLoadError(rInv), /Turnstile settings/i);

  // Network/CORS failure
  mockFetchImpl = async () => { throw new TypeError('Failed to fetch'); };
  const rNet = await ctx.fetchPublicAppConfig();
  assert.equal(rNet.ok, false);
  assert.equal(rNet.errorType, 'NETWORK_ERROR');
  assert.match(ctx.describeConfigLoadError(rNet), /Network\/CORS error/i);

  // Successful retry recovery (and verify zero custom headers sent!)
  let seenHeaders = null;
  mockFetchImpl = async (url, opts) => {
    seenHeaders = opts && opts.headers;
    assert.match(url, /\/api\/app\/config\?_ts=\d+$/);
    assert.equal(opts.cache, 'no-store');
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        turnstile: { enabled: true, siteKey: '0x4AAAAAAGxS__8eFD3_1xEE', configuredSecret: true, environment: 'production' }
      })
    };
  };
  const rOk = await ctx.fetchPublicAppConfig();
  assert.equal(rOk.ok, true);
  assert.equal(seenHeaders, undefined);
  assert.equal(applied.turnstile.siteKey, '0x4AAAAAAGxS__8eFD3_1xEE');
});

test('24-hour daily Turnstile verification: reopen within 24h skips CAPTCHA, expiry/revocation/risk re-challenges, cross-user blocked, both actions & prod test-key rejection work', async () => {
  const {
    DEFAULT_ANTI_FRAUD_CONFIG: secCfg,
    recordUserDailyVerification,
    revokeUserDailyVerification,
    evaluateUserDailyVerification
  } = await import('./security.js');

  assert.equal(secCfg.captchaSessionTtlMs, 24 * 60 * 60 * 1000);

  // Unit check: record, valid within 24h, expired after 24h, revoked
  const now = Date.now();
  const secStore = { captchaSessions: {} };
  const user = { userId: '9101', security: {} };
  recordUserDailyVerification(user, { nowMs: now, sessionHash: 'hash_abc' });

  const inside24h = evaluateUserDailyVerification({
    userState: user,
    secStore,
    userId: '9101',
    verifiedTelegram: true,
    nowMs: now + 23 * 60 * 60 * 1000
  });
  assert.equal(inside24h.ok, true);
  assert.equal(inside24h.verificationMode, 'server_daily_record');

  // Without verified Telegram identity, headerless daily record is rejected
  const unverifiedTg = evaluateUserDailyVerification({
    userState: user,
    secStore,
    userId: '9101',
    verifiedTelegram: false,
    nowMs: now + 60 * 1000
  });
  assert.equal(unverifiedTg.ok, false);
  assert.equal(unverifiedTg.error, 'CAPTCHA_REQUIRED');

  // After 24h expires -> fresh CAPTCHA required
  const expired24h = evaluateUserDailyVerification({
    userState: user,
    secStore,
    userId: '9101',
    verifiedTelegram: true,
    nowMs: now + 24 * 60 * 60 * 1000 + 1
  });
  assert.equal(expired24h.ok, false);
  assert.equal(expired24h.error, 'CAPTCHA_SESSION_EXPIRED');

  // Suspicious signal / revocation invalidates immediately
  revokeUserDailyVerification(user, { secStore, userId: '9101', reason: 'CAPTCHA_TOKEN_REUSED', nowMs: now + 1000 });
  const revokedRes = evaluateUserDailyVerification({
    userState: user,
    secStore,
    userId: '9101',
    verifiedTelegram: true,
    nowMs: now + 2000
  });
  assert.equal(revokedRes.ok, false);
  assert.equal(revokedRes.error, 'CAPTCHA_RISK_CHALLENGE_REQUIRED');

  // Worker end-to-end tests
  const kv = createMemoryKV({
    'zenivora:user:9102': JSON.stringify({
      userId: '9102',
      firstName: 'DailyUser',
      welcomePackGranted: true,
      miningPackageMigrationV1: true,
      referralData: { referredBy: '9100', verified: false, status: 'pending' }
    }),
    'zenivora:user:9103': JSON.stringify({
      userId: '9103',
      firstName: 'OtherUser',
      welcomePackGranted: true,
      miningPackageMigrationV1: true
    })
  });
  const env = makeFullEnv(kv, {
    TURNSTILE_EXPECTED_HOSTNAME: 'zenithearn.github.io',
    TURNSTILE_EXPECTED_ACTION: 'zenivora_access'
  });

  // 1. First-time user must verify
  const statusBefore = await callWorker(env, 'GET', '/api/captcha/status', {
    headers: makeTgHeaders('9102')
  });
  assert.equal(statusBefore.status, 200);
  assert.equal(statusBefore.json.verified, false);
  assert.equal(statusBefore.json.error, 'CAPTCHA_REQUIRED');

  // 2. Production test-key rejection parity on Worker (/api/captcha/verify)
  await withMockedFetch(async () => ({
    ok: true,
    json: async () => ({
      success: true,
      hostname: 'zenithearn.github.io',
      action: 'zenivora_access',
      metadata: { result_with_testing_key: true }
    })
  }), async () => {
    const testKeyRejected = await callWorker(env, 'POST', '/api/captcha/verify', {
      headers: makeTgHeaders('9102'),
      body: { userId: '9102', turnstileToken: 'tok-prod-test-key' }
    });
    assert.equal(testKeyRejected.status, 403);
    assert.equal(testKeyRejected.json.error, 'CAPTCHA_TEST_KEY_REJECTED');
  });

  // 3. Valid production verification with action zenivora_access grants 24h session
  let session9102 = '';
  await withMockedFetch(async () => ({
    ok: true,
    json: async () => ({
      success: true,
      hostname: 'zenithearn.github.io',
      action: 'zenivora_access'
    })
  }), async () => {
    const okVerify = await callWorker(env, 'POST', '/api/captcha/verify', {
      headers: makeTgHeaders('9102'),
      body: { userId: '9102', turnstileToken: 'tok-daily-valid-9102' }
    });
    assert.equal(okVerify.status, 200);
    assert.equal(okVerify.json.verified, true);
    assert.equal(okVerify.json.captchaSessionTtlSec, 86400);
    session9102 = okVerify.json.captchaSessionToken;

    // Replaying the same token revokes verification immediately for security
    // (we test replay later after testing valid reopen!)
  });

  // 4. Reopening Telegram within 24h (NO session token header, fresh Telegram initData) passes!
  const reopenStatus = await callWorker(env, 'GET', '/api/captcha/status', {
    headers: makeTgHeaders('9102')
  });
  assert.equal(reopenStatus.status, 200);
  assert.equal(reopenStatus.json.verified, true);
  assert.equal(reopenStatus.json.verificationMode, 'server_daily_record');

  const reopenTasks = await callWorker(env, 'GET', '/api/tasks/status?userId=9102', {
    headers: makeTgHeaders('9102')
  });
  assert.equal(reopenTasks.status, 200);
  assert.equal(reopenTasks.json.ok, true);

  // 5. Referral membership remains strictly independent (still pending!)
  const u9102After = JSON.parse(await kv.get('zenivora:user:9102'));
  assert.equal(u9102After.referralData.verified, false);
  assert.equal(u9102After.referralData.status, 'pending');

  // 6. Another user (9103) cannot reuse 9102's session token on Daily Claim, AND victim 9102 stays verified
  const crossUser = await callWorker(env, 'POST', '/api/mining/claim', {
    headers: makeTgHeaders('9103', { [CAPTCHA_SESSION_HEADER]: session9102 }),
    body: { userId: '9103' }
  });
  assert.equal(crossUser.status, 403);
  assert.equal(crossUser.json.error, 'CAPTCHA_SESSION_USER_MISMATCH');

  const victimStillOk = await callWorker(env, 'GET', '/api/captcha/status', {
    headers: makeTgHeaders('9102')
  });
  assert.equal(victimStillOk.json.verified, true);

  // 7. Token replay on 9102 revokes 9102's daily verification
  await withMockedFetch(async () => ({
    ok: true,
    json: async () => ({
      success: true,
      hostname: 'zenithearn.github.io',
      action: 'zenivora_access'
    })
  }), async () => {
    const replayRes = await callWorker(env, 'POST', '/api/captcha/verify', {
      headers: makeTgHeaders('9102'),
      body: { userId: '9102', turnstileToken: 'tok-daily-valid-9102' }
    });
    assert.equal(replayRes.status, 409);
    assert.equal(replayRes.json.error, 'CAPTCHA_TOKEN_REUSED');
  });

  const statusAfterReplay = await callWorker(env, 'GET', '/api/captcha/status', {
    headers: makeTgHeaders('9102')
  });
  assert.equal(statusAfterReplay.json.verified, false);
  assert.equal(statusAfterReplay.json.error, 'CAPTCHA_RISK_CHALLENGE_REQUIRED');

  // Old session token cannot be reused on Daily Claim after revocation
  const oldSessionAfterRevoke = await callWorker(env, 'POST', '/api/mining/claim', {
    headers: makeTgHeaders('9102', { [CAPTCHA_SESSION_HEADER]: session9102 }),
    body: { userId: '9102' }
  });
  assert.equal(oldSessionAfterRevoke.status, 403);

  // 8. Dual Turnstile action compatibility: /api/referrals/captcha/verify accepts referral_verify & rejects wrong_action
  await withMockedFetch(async () => ({
    ok: true,
    json: async () => ({
      success: true,
      hostname: 'zenithearn.github.io',
      action: 'referral_verify'
    })
  }), async () => {
    const refCapOk = await callWorker(env, 'POST', '/api/referrals/captcha/verify', {
      headers: makeTgHeaders('9103'),
      body: { userId: '9103', turnstileToken: 'tok-ref-action-ok', interactive: true }
    });
    assert.equal(refCapOk.status, 200);
    assert.equal(refCapOk.json.verified, true);
  });

  await withMockedFetch(async () => ({
    ok: true,
    json: async () => ({
      success: true,
      hostname: 'zenithearn.github.io',
      action: 'wrong_action'
    })
  }), async () => {
    const refCapBad = await callWorker(env, 'POST', '/api/referrals/captcha/verify', {
      headers: makeTgHeaders('9103'),
      body: { userId: '9103', turnstileToken: 'tok-ref-action-bad', interactive: true }
    });
    assert.equal(refCapBad.status, 403);
    assert.equal(refCapBad.json.error, 'CAPTCHA_ACTION_MISMATCH');
  });

  // 9. Frontend does not open CAPTCHA on boot, restricts auto-modal to Daily Claim, and never stores CAPTCHA token in localStorage
  const html = fs.readFileSync('index.html', 'utf8');
  assert.match(html, /isDailyMiningClaimApiUrl/);
  assert.equal(/localStorage\.setItem\([^)]*captcha/i.test(html), false);
});

test('Daily-Claim-Only CAPTCHA scoping: frontend triggers, low-risk routes, referral verification, anti-fraud, forged flags, and Node Express parity', async () => {
  const { spawn } = await import('node:child_process');
  const os = await import('node:os');
  const path = await import('node:path');

  // 1. Frontend static contract: boot never opens modal, fetch guard only opens modal on Daily Claim, inline referral Turnstile only for risk-challenged referrals
  const html = fs.readFileSync('index.html', 'utf8');
  const bootMatch = html.match(/\(async function bootZenivoraWithSecurityGate\(\)[\s\S]*?\}\)\(\);/);
  assert.ok(bootMatch, 'bootZenivoraWithSecurityGate must exist');
  assert.equal(bootMatch[0].includes('openZenivoraTurnstileGate'), false, 'Boot must never open Turnstile gate modal');
  assert.equal(bootMatch[0].includes('zv-turnstile-locked'), false, 'Boot must never lock screen with Turnstile overlay');

  const guardMatch = html.match(/\(function installZenivoraCaptchaFetchGuard\(\)[\s\S]*?\}\)\(\);/);
  assert.ok(guardMatch, 'installZenivoraCaptchaFetchGuard must exist');
  assert.match(guardMatch[0], /isDailyMiningClaimApiUrl\(rawUrl\)/);
  assert.match(guardMatch[0], /if\s*\(isClaimRoute\s*&&\s*res/);

  const shouldRenderMatch = html.match(/function shouldRenderTurnstileChallenge\(rv\)[\s\S]*?\n\}/);
  assert.ok(shouldRenderMatch);
  assert.equal(shouldRenderMatch[0].includes('!rv.captchaVerified'), false, 'Low-risk referrals must not render Turnstile just because captchaVerified is false');
  assert.match(shouldRenderMatch[0], /return Boolean\(rv\.requiresAdditionalCaptcha\);/);

  // 2-5, 8, 9. Worker fetch() end-to-end scoping
  const now = Date.now();
  const makeWp = (id) => ({ welcomePackGranted: true, giftPackStats: { welcomePackGranted: true, welcomePackGrantId: `WELCOME_${id}`, totalAwarded: 0 } });
  const kv = createMemoryKV({
    'zenivora:tasks': [
      { id: 'task_channel', title: 'Channel', url: 'https://t.me/ZenivoraUpdate', chatTarget: '@ZenivoraUpdate', verificationType: 'telegram_channel', reward: 0.01, enabled: true },
      { id: 'task_group', title: 'Group', url: 'https://t.me/ZenivoraCommunity', chatTarget: '@ZenivoraCommunity', verificationType: 'telegram_group', reward: 0.01, enabled: true }
    ],
    'zenivora:users:index': ['9501', '9502', '9503'],
    'zenivora:user:9501': makeUser('9501', { ...makeWp('9501'), giftPacksAvailable: 1 }),
    'zenivora:user:9502': makeUser('9502', {
      ...makeWp('9502'),
      referralData: { referredBy: '9501', referredAt: now - 5000, verified: false, status: 'pending', mandatoryTasks: {}, referrals: [] }
    }),
    'zenivora:user:9503': makeUser('9503', {
      ...makeWp('9503'),
      rewardHistory: Array.from({ length: 12 }, (_, i) => ({ id: `SC-${i}`, type: 'gift_pack', amount: 0.05, claimedAt: now - (i + 1) * 1000 })),
      referralData: { referredBy: '9501', referredAt: now - 5000, verified: false, status: 'pending', mandatoryTasks: {}, referrals: [] }
    })
  });
  const env = makeFullEnv(kv);

  // Unauthenticated access still rejected on non-claim routes
  const unauthTasks = await callWorker(env, 'GET', '/api/tasks/status?userId=9502');
  assert.equal(unauthTasks.status, 401);
  assert.equal(unauthTasks.json.error, 'TELEGRAM_VERIFICATION_REQUIRED');

  // Normal low-risk user with NO CAPTCHA session can use Gift, Tasks, Deposits, Withdrawals, Referrals
  for (const [method, urlPath, body] of [
    ['GET', '/api/tasks/status?userId=9502', null],
    ['GET', '/api/gifts/packs/status?userId=9502', null],
    ['GET', '/api/deposits?userId=9502', null],
    ['GET', '/api/withdrawals?userId=9502', null],
    ['GET', '/api/referrals/dashboard?userId=9502', null]
  ]) {
    const r = await callWorker(env, method, urlPath, { headers: makeTgHeaders('9502'), body });
    assert.notEqual(r.json?.error, 'CAPTCHA_REQUIRED', `${urlPath} must not require CAPTCHA`);
    assert.equal(r.status, 200, `${urlPath} must succeed with valid Telegram initData`);
  }

  // Gift Pack opening does not require CAPTCHA for low-risk user
  const giftOpen = await callWorker(env, 'POST', '/api/gifts/packs/open', {
    headers: makeTgHeaders('9501'),
    body: { userId: '9501' }
  });
  assert.notEqual(giftOpen.json?.error, 'CAPTCHA_REQUIRED');
  assert.equal(giftOpen.status, 200);

  // Daily Claim still strictly enforces CAPTCHA and ignores forged frontend flags
  const forgedClaim = await callWorker(env, 'POST', '/api/mining/claim', {
    headers: makeTgHeaders('9502'),
    body: { userId: '9502', captchaVerified: true, skipCaptcha: true, riskLevel: 'LOW' }
  });
  assert.equal(forgedClaim.status, 403);
  assert.equal(forgedClaim.json.error, 'CAPTCHA_REQUIRED');
  assert.equal(forgedClaim.json.captchaRequired, true);

  // Referral verification checks BOTH chats: missing 1 chat -> 403 MEMBERSHIP_INCOMPLETE
  await withMockedFetch(async (url) => {
    const isCh = decodeURIComponent(url).includes('@ZenivoraUpdate');
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, result: { status: isCh ? 'member' : 'left', user: { id: 9502, is_bot: false } } })
    };
  }, async () => {
    const half = await callWorker(env, 'POST', '/api/referrals/verify-membership', {
      headers: makeTgHeaders('9502'),
      body: { userId: '9502', deviceId: 'zd_low_risk_9502' }
    });
    assert.equal(half.status, 403);
    assert.equal(half.json.error, 'MEMBERSHIP_INCOMPLETE');
  });

  // Low-risk referral joining BOTH chats verifies immediately WITHOUT CAPTCHA & awards 1 pack
  await withMockedFetch(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, result: { status: 'member', user: { id: 9502, is_bot: false } } })
  }), async () => {
    const okRef = await callWorker(env, 'POST', '/api/referrals/verify-membership', {
      headers: makeTgHeaders('9502'),
      body: { userId: '9502', deviceId: 'zd_low_risk_9502' }
    });
    assert.equal(okRef.status, 200);
    assert.equal(okRef.json.verified, true);
    assert.equal(okRef.json.packsAwarded, 1);
  });

  // Suspicious referral (12 recent reward claims) STILL gets held with 403 RISK_BLOCKED even without CAPTCHA
  await withMockedFetch(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, result: { status: 'member', user: { id: 9503, is_bot: false } } })
  }), async () => {
    const riskRef = await callWorker(env, 'POST', '/api/referrals/verify-membership', {
      headers: makeTgHeaders('9503'),
      body: { userId: '9503', deviceId: 'zd_risk_9503', riskLevel: 'LOW', rewardClaimCount: 0 }
    });
    assert.equal(riskRef.status, 403);
    assert.equal(riskRef.json.error, 'RISK_BLOCKED');
  });

  // 10. Node Express server.js parity with TURNSTILE_SECRET_KEY enabled
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zenivora-scope-'));
  const dbPath = path.join(tmpDir, 'db.json');
  const port = 39000 + Math.floor(Math.random() * 1500);
  fs.writeFileSync(dbPath, JSON.stringify({
    'zenivora:users:index': ['9601'],
    'zenivora:user:9601': makeUser('9601', makeWp('9601'))
  }, null, 2));

  const proc = spawn(process.execPath, ['server.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      ZENIVORA_DB_FILE: dbPath,
      TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN,
      TURNSTILE_SITE_KEY: '0x4AAAAAAGxS__8eFD3_1xEE',
      TURNSTILE_SECRET_KEY: TEST_TS_SECRET,
      NODE_ENV: 'production'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  try {
    const baseUrl = `http://127.0.0.1:${port}`;
    let ready = false;
    for (let i = 0; i < 40; i++) {
      try {
        const ping = await fetch(`${baseUrl}/api/app/config`);
        if (ping.ok) { ready = true; break; }
      } catch {}
      await new Promise(r => setTimeout(r, 100));
    }
    assert.equal(ready, true, 'Express server.js must start for CAPTCHA scoping parity test');

    // Missing initData -> 401
    const noAuth = await fetch(`${baseUrl}/api/tasks/status?userId=9601`);
    assert.equal(noAuth.status, 401);

    // Non-claim route with valid initData and NO CAPTCHA -> 200
    const tasksNode = await fetch(`${baseUrl}/api/tasks/status?userId=9601`, {
      headers: makeTgHeaders('9601')
    });
    assert.equal(tasksNode.status, 200);

    // Daily Claim with valid initData and NO CAPTCHA -> 403 CAPTCHA_REQUIRED (even with forged flags)
    const claimNode = await fetch(`${baseUrl}/api/mining/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...makeTgHeaders('9601') },
      body: JSON.stringify({ userId: '9601', captchaVerified: true, skipCaptcha: true })
    });
    const claimBody = await claimNode.json();
    assert.equal(claimNode.status, 403);
    assert.equal(claimBody.error, 'CAPTCHA_REQUIRED');
    assert.equal(claimBody.captchaRequired, true);
  } finally {
    proc.kill('SIGTERM');
    await new Promise(r => proc.once('exit', r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


